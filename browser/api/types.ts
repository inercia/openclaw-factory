import type { SessionRow } from "@openclaw/gateway-protocol";

import type { ControlUiAgent } from "openclaw/plugin-sdk/control-ui";
export type AgentsListResult = { defaultId: string; agents: Array<ControlUiAgent> };
export type GatewaySessionRow = Omit<SessionRow, "createdSurface"> & {
  createdSurface?: SessionRow["createdSurface"] | "github-publication";
  hasActiveRun?: boolean;
  hasActiveSubagentRun?: boolean;
  abortedLastRun?: boolean;
  /** Checkout managed by OpenClaw for this session, when one was requested. */
  worktree?: {
    id?: string;
    branch?: string;
    repoRoot?: string;
  };
};
