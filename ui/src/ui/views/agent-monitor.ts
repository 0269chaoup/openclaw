import { html, nothing } from "lit";
import { parseAgentSessionKey } from "../../../../src/routing/session-key.js";
import { t } from "../../i18n/index.ts";
import { clampText, formatRelativeTimestamp } from "../format.ts";
import type {
  AgentsListResult,
  GatewayAgentRow,
  GatewaySessionRow,
  LogEntry,
  SessionsListResult,
} from "../types.ts";

const ACTIVE_WINDOW_MS = 10 * 60 * 1000;

type AgentMonitorProps = {
  loading: boolean;
  agentsList: AgentsListResult | null;
  sessionsResult: SessionsListResult | null;
  logsEntries: LogEntry[];
  logsLastFetchAt: number | null;
  agentsError: string | null;
  sessionsError: string | null;
  logsError: string | null;
  onRefresh: () => void | Promise<void>;
};

type AgentMonitorStatus = "active" | "idle" | "error";

type AgentMonitorRow = {
  agent: GatewayAgentRow;
  isDefault: boolean;
  status: AgentMonitorStatus;
  sessionCount: number;
  lastActivityAt: number | null;
  lastSession: GatewaySessionRow | null;
  sessions: GatewaySessionRow[];
  lastError: LogEntry | null;
  abortedLastRun: boolean;
};

function formatAbsolute(value: number | null): string {
  if (!value) {
    return t("common.na");
  }
  return new Date(value).toLocaleString();
}

function parseLogTime(value?: string | null): number | null {
  if (!value) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function resolveSessionAgentId(session: GatewaySessionRow, defaultId: string): string {
  return parseAgentSessionKey(session.key)?.agentId ?? defaultId;
}

function resolveSessionTitle(session: GatewaySessionRow): string {
  return (
    session.displayName?.trim() ||
    session.label?.trim() ||
    session.subject?.trim() ||
    session.room?.trim() ||
    session.key
  );
}

function resolveModelLabel(session: GatewaySessionRow | null): string {
  if (!session) {
    return t("common.na");
  }
  const parts = [session.modelProvider?.trim(), session.model?.trim()].filter(Boolean);
  return parts.length ? parts.join("/") : t("common.na");
}

function matchesAgentLog(entry: LogEntry, agentId: string, sessionKeys: string[]): boolean {
  const haystack = [entry.raw, entry.message, entry.subsystem]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  if (!haystack) {
    return false;
  }
  const loweredAgentId = agentId.toLowerCase();
  if (
    haystack.includes(`agent:${loweredAgentId}:`) ||
    haystack.includes(`"agentid":"${loweredAgentId}"`) ||
    haystack.includes(`agentid=${loweredAgentId}`) ||
    haystack.includes(`agent=${loweredAgentId}`)
  ) {
    return true;
  }
  return sessionKeys.some((key) => haystack.includes(key.toLowerCase()));
}

function resolveLastError(
  logsEntries: LogEntry[],
  agentId: string,
  sessionKeys: string[],
): LogEntry | null {
  for (let index = logsEntries.length - 1; index >= 0; index -= 1) {
    const entry = logsEntries[index];
    if (entry.level !== "error" && entry.level !== "fatal") {
      continue;
    }
    if (matchesAgentLog(entry, agentId, sessionKeys)) {
      return entry;
    }
  }
  return null;
}

function buildRows(props: AgentMonitorProps): AgentMonitorRow[] {
  const agents = props.agentsList?.agents ?? [];
  const defaultId = props.agentsList?.defaultId ?? "main";
  const sessions = props.sessionsResult?.sessions ?? [];
  const now = Date.now();

  return [...agents]
    .map((agent) => {
      const agentSessions = sessions
        .filter((session) => resolveSessionAgentId(session, defaultId) === agent.id)
        .toSorted((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
      const lastSession = agentSessions[0] ?? null;
      const lastActivityAt = lastSession?.updatedAt ?? null;
      const sessionKeys = agentSessions.map((session) => session.key);
      const lastError = resolveLastError(props.logsEntries, agent.id, sessionKeys);
      const abortedLastRun = agentSessions.some((session) => Boolean(session.abortedLastRun));
      let status: AgentMonitorStatus = "idle";
      if (lastError || abortedLastRun) {
        status = "error";
      } else if (lastActivityAt && now - lastActivityAt <= ACTIVE_WINDOW_MS) {
        status = "active";
      }
      return {
        agent,
        isDefault: agent.id === defaultId,
        status,
        sessionCount: agentSessions.length,
        lastActivityAt,
        lastSession,
        sessions: agentSessions.slice(0, 4),
        lastError,
        abortedLastRun,
      };
    })
    .toSorted((left, right) => {
      const statusRank = { error: 0, active: 1, idle: 2 } as const;
      const rank = statusRank[left.status] - statusRank[right.status];
      if (rank !== 0) {
        return rank;
      }
      if (left.isDefault !== right.isDefault) {
        return left.isDefault ? -1 : 1;
      }
      const timeDelta = (right.lastActivityAt ?? 0) - (left.lastActivityAt ?? 0);
      if (timeDelta !== 0) {
        return timeDelta;
      }
      return left.agent.id.localeCompare(right.agent.id);
    });
}

function renderStatus(status: AgentMonitorStatus) {
  const palette =
    status === "error"
      ? { bg: "rgba(239, 68, 68, 0.12)", fg: "#ef4444", label: "Error" }
      : status === "active"
        ? { bg: "rgba(34, 197, 94, 0.12)", fg: "#22c55e", label: "Active" }
        : { bg: "rgba(148, 163, 184, 0.12)", fg: "#94a3b8", label: "Idle" };
  return html`<span
    class="pill"
    style="background:${palette.bg}; color:${palette.fg}; border: 1px solid ${palette.bg};"
  >${palette.label}</span>`;
}

function renderStat(label: string, value: string | number, hint?: string) {
  return html`
    <section class="card" style="padding: 14px 16px;">
      <div class="muted" style="font-size: 12px;">${label}</div>
      <div style="font-size: 28px; font-weight: 700; margin-top: 6px;">${value}</div>
      ${hint ? html`<div class="muted" style="margin-top: 4px; font-size: 12px;">${hint}</div>` : nothing}
    </section>
  `;
}

export function renderAgentMonitor(props: AgentMonitorProps) {
  const rows = buildRows(props);
  const activeCount = rows.filter((row) => row.status === "active").length;
  const errorCount = rows.filter((row) => row.status === "error").length;
  const totalSessions = rows.reduce((sum, row) => sum + row.sessionCount, 0);
  const lastRefreshLabel = props.logsLastFetchAt
    ? formatRelativeTimestamp(props.logsLastFetchAt)
    : t("common.na");

  return html`
    <section class="card">
      <div class="row" style="justify-content: space-between; gap: 12px; align-items: flex-start;">
        <div>
          <div class="card-title">Live workload snapshot</div>
          <div class="card-sub">
            Aggregates agent registry, recent sessions, and buffered error logs into one place.
          </div>
        </div>
        <div class="row" style="gap: 8px; align-items: center;">
          <div class="muted" style="font-size: 12px;">Last refresh: ${lastRefreshLabel}</div>
          <button class="btn" ?disabled=${props.loading} @click=${props.onRefresh}>
            ${props.loading ? "Refreshing…" : t("common.refresh")}
          </button>
        </div>
      </div>

      ${
        props.agentsError || props.sessionsError || props.logsError
          ? html`
            <div class="callout danger" style="margin-top: 14px;">
              ${[props.agentsError, props.sessionsError, props.logsError].filter(Boolean).join(" · ")}
            </div>
          `
          : nothing
      }

      <div
        style="display:grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); margin-top: 16px;"
      >
        ${renderStat("Agents", rows.length, props.agentsList?.defaultId ? `default: ${props.agentsList.defaultId}` : undefined)}
        ${renderStat("Active", activeCount, "updated in the last 10 minutes")}${renderStat("Errors", errorCount, "recent error log or aborted run")}${renderStat("Recent sessions", totalSessions, `${props.logsEntries.length} log lines buffered`)}
      </div>
    </section>

    ${
      rows.length === 0
        ? html`
            <section class="card" style="margin-top: 16px">
              <div class="muted">No agents found yet.</div>
            </section>
          `
        : html`
          <div
            style="display:grid; gap: 16px; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); margin-top: 16px;"
          >
            ${rows.map(
              (row) => html`
                <section class="card">
                  <div class="row" style="justify-content: space-between; align-items: flex-start; gap: 12px;">
                    <div>
                      <div class="card-title" style="display:flex; gap: 8px; align-items: center; flex-wrap: wrap;">
                        <span>${row.agent.name?.trim() || row.agent.identity?.name?.trim() || row.agent.id}</span>
                        ${
                          row.isDefault
                            ? html`
                                <span class="pill">default</span>
                              `
                            : nothing
                        }
                      </div>
                      <div class="card-sub mono">${row.agent.id}</div>
                    </div>
                    ${renderStatus(row.status)}
                  </div>

                  <div
                    style="display:grid; gap: 10px; grid-template-columns: repeat(2, minmax(0, 1fr)); margin-top: 14px;"
                  >
                    <div>
                      <div class="muted" style="font-size: 12px;">Sessions</div>
                      <div style="font-weight: 600; margin-top: 4px;">${row.sessionCount}</div>
                    </div>
                    <div>
                      <div class="muted" style="font-size: 12px;">Last activity</div>
                      <div style="font-weight: 600; margin-top: 4px;" title=${formatAbsolute(row.lastActivityAt)}>
                        ${row.lastActivityAt ? formatRelativeTimestamp(row.lastActivityAt) : t("common.na")}
                      </div>
                    </div>
                    <div>
                      <div class="muted" style="font-size: 12px;">Latest model</div>
                      <div class="mono" style="margin-top: 4px; word-break: break-word;">
                        ${resolveModelLabel(row.lastSession)}
                      </div>
                    </div>
                    <div>
                      <div class="muted" style="font-size: 12px;">Latest session</div>
                      <div class="mono" style="margin-top: 4px; word-break: break-word;">
                        ${row.lastSession ? clampText(resolveSessionTitle(row.lastSession), 42) : t("common.na")}
                      </div>
                    </div>
                  </div>

                  <div style="margin-top: 14px;">
                    <div class="muted" style="font-size: 12px; margin-bottom: 6px;">Recent sessions</div>
                    ${
                      row.sessions.length === 0
                        ? html`
                            <div class="muted">No recent sessions in the current window.</div>
                          `
                        : html`
                          <div style="display:grid; gap: 8px;">
                            ${row.sessions.map(
                              (session) => html`
                                <div
                                  style="padding: 10px 12px; border-radius: 12px; border: 1px solid var(--color-border, rgba(148, 163, 184, 0.2)); background: var(--color-surface-muted, rgba(148, 163, 184, 0.04));"
                                >
                                  <div style="display:flex; justify-content: space-between; gap: 12px; align-items: center;">
                                    <div class="mono" style="font-size: 12px; word-break: break-word;">
                                      ${clampText(resolveSessionTitle(session), 60)}
                                    </div>
                                    <div class="muted" style="font-size: 12px; white-space: nowrap;" title=${formatAbsolute(session.updatedAt)}>
                                      ${session.updatedAt ? formatRelativeTimestamp(session.updatedAt) : t("common.na")}
                                    </div>
                                  </div>
                                  <div class="muted" style="margin-top: 6px; font-size: 12px;">
                                    ${session.surface || session.kind}${session.model ? html` · ${resolveModelLabel(session)}` : nothing}
                                    ${session.totalTokens ? html` · ${session.totalTokens.toLocaleString()} tok` : nothing}
                                  </div>
                                </div>
                              `,
                            )}
                          </div>
                        `
                    }
                  </div>

                  <div style="margin-top: 14px;">
                    <div class="muted" style="font-size: 12px; margin-bottom: 6px;">Recent error</div>
                    ${
                      row.lastError
                        ? html`
                          <div class="callout danger">
                            <div class="mono" style="font-size: 12px; margin-bottom: 4px;">
                              ${row.lastError.time ? formatRelativeTimestamp(parseLogTime(row.lastError.time)) : "recent"}
                            </div>
                            <div class="mono" style="word-break: break-word;">
                              ${clampText(row.lastError.message ?? row.lastError.raw, 180)}
                            </div>
                          </div>
                        `
                        : row.abortedLastRun
                          ? html`
                              <div class="callout danger">
                                Recent run aborted but no matching error log was found in the current buffer.
                              </div>
                            `
                          : html`
                              <div class="muted">No recent error signal.</div>
                            `
                    }
                  </div>
                </section>
              `,
            )}
          </div>
        `
    }
  `;
}
