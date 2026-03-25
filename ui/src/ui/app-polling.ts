import type { OpenClawApp } from "./app.ts";
import { loadAgents } from "./controllers/agents.ts";
import { loadDebug } from "./controllers/debug.ts";
import { loadLogs } from "./controllers/logs.ts";
import { loadNodes } from "./controllers/nodes.ts";
import { loadSessions } from "./controllers/sessions.ts";

type PollingHost = {
  nodesPollInterval: number | null;
  logsPollInterval: number | null;
  debugPollInterval: number | null;
  agentMonitorPollInterval: number | null;
  tab: string;
};

const AGENT_MONITOR_ACTIVE_MINUTES = 240;
const AGENT_MONITOR_LIMIT = 200;

export function startNodesPolling(host: PollingHost) {
  if (host.nodesPollInterval != null) {
    return;
  }
  host.nodesPollInterval = window.setInterval(
    () => void loadNodes(host as unknown as OpenClawApp, { quiet: true }),
    5000,
  );
}

export function stopNodesPolling(host: PollingHost) {
  if (host.nodesPollInterval == null) {
    return;
  }
  clearInterval(host.nodesPollInterval);
  host.nodesPollInterval = null;
}

export function startLogsPolling(host: PollingHost) {
  if (host.logsPollInterval != null) {
    return;
  }
  host.logsPollInterval = window.setInterval(() => {
    if (host.tab !== "logs") {
      return;
    }
    void loadLogs(host as unknown as OpenClawApp, { quiet: true });
  }, 2000);
}

export function stopLogsPolling(host: PollingHost) {
  if (host.logsPollInterval == null) {
    return;
  }
  clearInterval(host.logsPollInterval);
  host.logsPollInterval = null;
}

export function startDebugPolling(host: PollingHost) {
  if (host.debugPollInterval != null) {
    return;
  }
  host.debugPollInterval = window.setInterval(() => {
    if (host.tab !== "debug") {
      return;
    }
    void loadDebug(host as unknown as OpenClawApp);
  }, 3000);
}

export function stopDebugPolling(host: PollingHost) {
  if (host.debugPollInterval == null) {
    return;
  }
  clearInterval(host.debugPollInterval);
  host.debugPollInterval = null;
}

export function startAgentMonitorPolling(host: PollingHost) {
  if (host.agentMonitorPollInterval != null) {
    return;
  }
  host.agentMonitorPollInterval = window.setInterval(() => {
    if (host.tab !== "agentMonitor") {
      return;
    }
    void loadAgents(host as unknown as OpenClawApp);
    void loadSessions(host as unknown as OpenClawApp, {
      activeMinutes: AGENT_MONITOR_ACTIVE_MINUTES,
      limit: AGENT_MONITOR_LIMIT,
      includeGlobal: true,
      includeUnknown: false,
    });
    void loadLogs(host as unknown as OpenClawApp, { quiet: true });
  }, 4000);
}

export function stopAgentMonitorPolling(host: PollingHost) {
  if (host.agentMonitorPollInterval == null) {
    return;
  }
  clearInterval(host.agentMonitorPollInterval);
  host.agentMonitorPollInterval = null;
}
