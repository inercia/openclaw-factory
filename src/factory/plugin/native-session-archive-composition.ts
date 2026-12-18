import { registerFactoryNativeSessionArchiveGuard } from "../delivery/native-session-archive-guard.ts";
import { readBackendSessionLinksWithRunState } from "../scheduler/scheduler-session-links.ts";
import type { DashboardSettingsService } from "../store/dashboard-settings.ts";
import { decodeShowPayload } from "../store/decode.ts";
import type { FactoryRepository } from "../store/repository.ts";
import type { FactoryPluginConfig } from "./config.ts";
import type { FactoryPluginHost } from "./host.ts";
import { readAgentIds, readLiveArchivePolicy } from "./scheduler-composition.ts";
import { recordNativePrAutomationBlockReason } from "../delivery/native-pr-automation-status.ts";

/** Compose the native sessions-tool archive guard from live backend dependencies. */
export function composeFactoryNativeSessionArchiveGuard(input: {
  readonly api: FactoryPluginHost;
  readonly config: FactoryPluginConfig;
  readonly repository: FactoryRepository;
  readonly dashboardSettings: DashboardSettingsService;
  readonly isCurrent: () => boolean;
}): void {
  const { api, config, repository, dashboardSettings } = input;
  registerFactoryNativeSessionArchiveGuard({
    api,
    isCurrent: input.isCurrent,
    dependencies: {
      readLinks: async () => readBackendSessionLinksWithRunState(
        api.runtime,
        api.runtime ? readAgentIds(api.runtime) : null,
        true,
      ),
      readTicket: async (workspaceId, ticketId) => {
        const result = await repository.readFresh(workspaceId, { command: "show", id: ticketId });
        if (!result.ok) {
          if (result.error.code === "not_found") return { status: "missing" };
          throw new Error(`Ticket read failed: ${result.error.message}`);
        }
        const row = decodeShowPayload(result.value).issues.find((candidate) => candidate.id === ticketId);
        if (!row || typeof row.status !== "string" || !row.status) {
          throw new Error("Ticket read returned no status");
        }
        return { status: "found", ticketStatus: row.status };
      },
      readIdleMs: async (workspaceId) => {
        const settings = await dashboardSettings.read(workspaceId, { fresh: true });
        const live = api.runtime ? readLiveArchivePolicy(api.runtime, config.sessions) : {
          enabled: config.sessions?.archiveOnDeparture ?? true,
          idleMs: config.sessions?.archiveOnDepartureIdleMs ?? 60_000,
        };
        return settings.sources["sessions.archiveOnDepartureIdleMs"] === "store" && settings.sessions
          ? settings.sessions.archiveOnDepartureIdleMs
          : live.idleMs;
      },
      recordBlockReason: recordNativePrAutomationBlockReason,
    },
  });
}
