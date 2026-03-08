import {
  DiscordError,
  RateLimitError,
  RequestClient,
  type QueuedRequest,
  type RequestClientOptions,
  type RequestData,
} from "@buape/carbon";

type BucketState = {
  delayUntil: number;
  extraBackoff: number;
  remaining: number;
};

type DiscordQuery = Record<string, string | number | boolean>;

type DiscordMultipartFile = {
  data: Blob | BufferSource | string;
  name: string;
  description?: string;
};

type DiscordMultipartPayload = Record<string, unknown> & {
  content?: string;
  attachments: Array<{ id: number; filename: string; description?: string }>;
  files?: DiscordMultipartFile[];
  data?: {
    files?: DiscordMultipartFile[];
  };
};

type QueuedDiscordRequest = {
  method: string;
  path: string;
  data?: RequestData;
  query?: DiscordQuery;
  resolve: (value?: unknown) => void;
  reject: (reason?: unknown) => void;
  routeKey: string;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(ms, 0)));

// Carbon's RequestClient uses global fetch internally, which bypasses the
// Discord-specific proxy wiring that OpenClaw already applies on the monitor
// side. This subclass keeps Carbon's public API and rate-limit behavior, while
// routing REST calls through an injected fetch implementation.
export class ProxyAwareDiscordRequestClient extends RequestClient {
  private readonly authToken: string;
  private readonly fetchImpl: typeof fetch;
  private proxyQueue: QueuedDiscordRequest[] = [];
  private proxyAbortController: AbortController | null = null;
  private proxyProcessingQueue = false;
  private proxyRouteBuckets = new Map<string, string>();
  private proxyBucketStates = new Map<string, BucketState>();
  private proxyGlobalRateLimitUntil = 0;

  constructor(token: string, fetchImpl: typeof fetch, options?: RequestClientOptions) {
    super(token, options);
    this.authToken = token;
    this.fetchImpl = fetchImpl;
  }

  override async get(path: string, query?: QueuedRequest["query"]): Promise<unknown> {
    return await this.requestWithInjectedFetch("GET", path, { query });
  }

  override async post(
    path: string,
    data?: RequestData,
    query?: QueuedRequest["query"],
  ): Promise<unknown> {
    return await this.requestWithInjectedFetch("POST", path, { data, query });
  }

  override async patch(
    path: string,
    data?: RequestData,
    query?: QueuedRequest["query"],
  ): Promise<unknown> {
    return await this.requestWithInjectedFetch("PATCH", path, { data, query });
  }

  override async put(
    path: string,
    data?: RequestData,
    query?: QueuedRequest["query"],
  ): Promise<unknown> {
    return await this.requestWithInjectedFetch("PUT", path, { data, query });
  }

  override async delete(
    path: string,
    data?: RequestData,
    query?: QueuedRequest["query"],
  ): Promise<unknown> {
    return await this.requestWithInjectedFetch("DELETE", path, { data, query });
  }

  override clearQueue(): void {
    this.proxyQueue = [];
  }

  override get queueSize(): number {
    return this.proxyQueue.length;
  }

  override abortAllRequests(): void {
    this.proxyAbortController?.abort();
    this.clearQueue();
  }

  private async requestWithInjectedFetch(
    method: string,
    path: string,
    params: { data?: RequestData; query?: DiscordQuery },
  ): Promise<unknown> {
    const routeKey = this.getRouteKeyForProxy(method, path);

    if (this.options.queueRequests) {
      if (
        typeof this.options.maxQueueSize === "number" &&
        this.options.maxQueueSize > 0 &&
        this.proxyQueue.length >= this.options.maxQueueSize
      ) {
        const stats = this.proxyQueue.reduce(
          (acc, item) => {
            const count = (acc.counts.get(item.routeKey) ?? 0) + 1;
            acc.counts.set(item.routeKey, count);
            if (count > acc.topCount) {
              acc.topCount = count;
              acc.topRoute = item.routeKey;
            }
            return acc;
          },
          {
            counts: new Map([[routeKey, 1]]),
            topRoute: routeKey,
            topCount: 1,
          },
        );
        throw new Error(
          `Request queue is full (${this.proxyQueue.length} / ${this.options.maxQueueSize}), you should implement a queuing system in your requests or raise the queue size in Carbon. Top offender: ${stats.topRoute}`,
        );
      }

      return new Promise((resolve, reject) => {
        this.proxyQueue.push({
          method,
          path,
          data: params.data,
          query: params.query,
          resolve,
          reject,
          routeKey,
        });
        void this.processInjectedQueue();
      });
    }

    return await this.executeInjectedRequest({
      method,
      path,
      data: params.data,
      query: params.query,
      routeKey,
      resolve: () => undefined,
      reject: () => undefined,
    });
  }

  private async executeInjectedRequest(request: QueuedDiscordRequest): Promise<unknown> {
    const { method, path, data, query, routeKey } = request;
    await this.waitForBucketForProxy(routeKey);

    const queryString = query
      ? `?${Object.entries(query)
          .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
          .join("&")}`
      : "";
    const url = `${this.options.baseUrl}${path}${queryString}`;
    const headers =
      this.authToken === "webhook"
        ? new Headers()
        : new Headers({
            Authorization: `${this.options.tokenHeader} ${this.authToken}`,
          });

    if (data?.headers) {
      for (const [key, value] of Object.entries(data.headers)) {
        headers.set(key, value);
      }
    }

    this.proxyAbortController = new AbortController();
    const timeoutMs =
      typeof this.options.timeout === "number" && this.options.timeout > 0
        ? this.options.timeout
        : undefined;

    let body: BodyInit | undefined;
    if (
      data?.body &&
      typeof data.body === "object" &&
      ("files" in data.body ||
        ("data" in data.body &&
          data.body.data &&
          typeof data.body.data === "object" &&
          "files" in data.body.data))
    ) {
      const payload = data.body as Record<string, unknown>;
      const normalizedPayload =
        typeof payload === "string"
          ? ({ content: payload, attachments: [] } as DiscordMultipartPayload)
          : ({ ...payload, attachments: [] } as DiscordMultipartPayload);
      data.body = normalizedPayload;

      const formData = new FormData();
      const files = this.resolveMultipartFiles(payload);

      for (const [index, file] of files.entries()) {
        let { data: fileData } = file;
        if (!(fileData instanceof Blob)) {
          fileData = new Blob([fileData]);
        }
        formData.append(`files[${index}]`, fileData, file.name);
        normalizedPayload.attachments.push({
          id: index,
          filename: file.name,
          description: file.description,
        });
      }

      const cleanedBody = {
        ...normalizedPayload,
        files: undefined,
      };
      formData.append("payload_json", JSON.stringify(cleanedBody));
      body = formData;
    } else if (data?.body != null) {
      headers.set("Content-Type", "application/json");
      body = data.rawBody ? (data.body as BodyInit) : JSON.stringify(data.body);
    }

    let timeoutId: NodeJS.Timeout | undefined;
    if (timeoutMs !== undefined) {
      timeoutId = setTimeout(() => {
        this.proxyAbortController?.abort();
      }, timeoutMs);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body,
        signal: this.proxyAbortController.signal,
      });
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }

    let rawBody = "";
    let parsedBody: unknown;
    try {
      rawBody = await response.text();
    } catch {
      rawBody = "";
    }

    if (rawBody.length > 0) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = undefined;
      }
    }

    if (response.status === 429) {
      const rateLimitBody =
        parsedBody &&
        typeof parsedBody === "object" &&
        "retry_after" in parsedBody &&
        "message" in parsedBody
          ? (parsedBody as { message: string; retry_after: number; global: boolean })
          : {
              message:
                typeof parsedBody === "string"
                  ? parsedBody
                  : rawBody || "You are being rate limited.",
              retry_after: (() => {
                const retryAfterHeader = response.headers.get("Retry-After");
                if (retryAfterHeader && !Number.isNaN(Number(retryAfterHeader))) {
                  return Number(retryAfterHeader);
                }
                return 1;
              })(),
              global: response.headers.get("X-RateLimit-Scope") === "global",
            };
      const rateLimitError = new RateLimitError(response, rateLimitBody);
      this.scheduleRateLimitForProxy(routeKey, path, rateLimitError);
      throw rateLimitError;
    }

    this.updateBucketFromHeadersForProxy(routeKey, path, response);

    if (response.status >= 400 && response.status < 600) {
      const discordErrorBody =
        parsedBody && typeof parsedBody === "object"
          ? parsedBody
          : {
              message: rawBody || "Discord API error",
              code: 0,
            };
      throw new DiscordError(response, discordErrorBody as { message: string; code: number });
    }

    if (parsedBody !== undefined) {
      return parsedBody;
    }
    if (rawBody.length > 0) {
      return rawBody;
    }
    return null;
  }

  private resolveMultipartFiles(payload: Record<string, unknown>): DiscordMultipartFile[] {
    const directFiles = payload.files;
    if (Array.isArray(directFiles)) {
      return directFiles as DiscordMultipartFile[];
    }
    const nested = payload.data;
    if (
      nested &&
      typeof nested === "object" &&
      Array.isArray((nested as { files?: unknown }).files)
    ) {
      return ((nested as { files?: unknown[] }).files ?? []) as DiscordMultipartFile[];
    }
    return [];
  }

  private async processInjectedQueue(): Promise<void> {
    if (this.proxyProcessingQueue) {
      return;
    }
    this.proxyProcessingQueue = true;

    while (this.proxyQueue.length > 0) {
      const queueItem = this.proxyQueue.shift();
      if (!queueItem) {
        continue;
      }
      const { resolve, reject } = queueItem;
      try {
        const result = await this.executeInjectedRequest(queueItem);
        resolve(result);
      } catch (error) {
        if (error instanceof RateLimitError && this.options.queueRequests) {
          this.proxyQueue.unshift(queueItem);
        } else if (error instanceof Error) {
          reject(error);
        } else {
          reject(new Error("Unknown error during request", { cause: error }));
        }
      } finally {
        this.proxyAbortController = null;
      }
    }

    this.proxyProcessingQueue = false;
    if (this.proxyQueue.length > 0) {
      void this.processInjectedQueue();
    }
  }

  private async waitForBucketForProxy(routeKey: string): Promise<void> {
    while (true) {
      const now = Date.now();
      if (this.proxyGlobalRateLimitUntil > now) {
        await sleep(this.proxyGlobalRateLimitUntil - now);
        continue;
      }

      const bucketKey = this.proxyRouteBuckets.get(routeKey) ?? routeKey;
      const bucket = this.proxyBucketStates.get(bucketKey);
      if (bucket && bucket.delayUntil > now) {
        await sleep(bucket.delayUntil - now);
        continue;
      }
      break;
    }
  }

  private scheduleRateLimitForProxy(routeKey: string, path: string, error: RateLimitError): void {
    const bucketKey = error.bucket
      ? this.getBucketKeyForProxy(routeKey, path, error.bucket)
      : (this.proxyRouteBuckets.get(routeKey) ?? routeKey);
    const waitTime = Math.max(0, Math.ceil(error.retryAfter * 1000));
    const now = Date.now();
    const bucket = this.proxyBucketStates.get(bucketKey) ?? {
      delayUntil: 0,
      extraBackoff: 0,
      remaining: 0,
    };
    const existingDelayPassed = bucket.delayUntil <= now;
    const extraBackoff = existingDelayPassed
      ? Math.min(bucket.extraBackoff ? bucket.extraBackoff * 2 : 1000, 60_000)
      : (bucket.extraBackoff ?? 0);
    const nextAvailable = now + waitTime + extraBackoff;
    this.proxyBucketStates.set(bucketKey, {
      delayUntil: nextAvailable,
      extraBackoff,
      remaining: 0,
    });
    this.proxyRouteBuckets.set(routeKey, bucketKey);
    if (error.scope === "global") {
      this.proxyGlobalRateLimitUntil = nextAvailable;
    }
  }

  private updateBucketFromHeadersForProxy(
    routeKey: string,
    path: string,
    response: Response,
  ): void {
    const bucketId = response.headers.get("X-RateLimit-Bucket");
    const remainingRaw = response.headers.get("X-RateLimit-Remaining");
    const resetAfterRaw = response.headers.get("X-RateLimit-Reset-After");
    const hasInfo = !!bucketId || !!remainingRaw || !!resetAfterRaw;
    if (!hasInfo) {
      return;
    }

    const key = bucketId
      ? this.getBucketKeyForProxy(routeKey, path, bucketId)
      : (this.proxyRouteBuckets.get(routeKey) ?? routeKey);
    if (bucketId) {
      this.proxyRouteBuckets.set(routeKey, key);
    }

    const remaining = remainingRaw ? Number(remainingRaw) : undefined;
    const resetAfter = resetAfterRaw ? Number(resetAfterRaw) * 1000 : undefined;
    const now = Date.now();
    const bucket = this.proxyBucketStates.get(key) ?? {
      delayUntil: 0,
      extraBackoff: 0,
      remaining: 1,
    };

    if (typeof remaining === "number" && !Number.isNaN(remaining)) {
      bucket.remaining = remaining;
    }
    if (typeof resetAfter === "number" && !Number.isNaN(resetAfter) && bucket.remaining <= 0) {
      bucket.delayUntil = now + resetAfter;
    } else if (bucket.remaining > 0) {
      bucket.delayUntil = 0;
    }
    bucket.extraBackoff = 0;
    this.proxyBucketStates.set(key, bucket);
  }

  private getBucketKeyForProxy(routeKey: string, path: string, bucketId: string): string {
    if (!bucketId) {
      return routeKey;
    }
    const major = this.getMajorParameterForProxy(path);
    return major ? `${bucketId}:${major}` : bucketId;
  }

  private getMajorParameterForProxy(path: string): string | null {
    const segments = path.split("/");
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      const prev = segments[index - 1];
      if (prev === "channels" || prev === "guilds") {
        return segment;
      }
      if (prev === "webhooks") {
        const webhookToken = segments[index + 1];
        return webhookToken ? `${segment}/${webhookToken}` : segment;
      }
    }
    return null;
  }

  private getRouteKeyForProxy(method: string, path: string): string {
    const segments = path.split("/");
    const normalized = segments
      .map((segment, index) => {
        if (!/^\d{16,}$/.test(segment)) {
          return segment;
        }
        const prev = segments[index - 1];
        if (prev && ["channels", "guilds"].includes(prev)) {
          return segment;
        }
        if (prev === "webhooks") {
          return segment;
        }
        if (segments[index - 2] === "webhooks") {
          return segment;
        }
        return ":id";
      })
      .join("/");
    return `${method}:${normalized}`;
  }
}
