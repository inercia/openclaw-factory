import type { SchedulerAutomationLookup } from "./scheduler-automation.ts";
import type { SchedulerServiceStatus } from "./scheduler-service-client.ts";

/**
 * Return an operational incident only when durable playing intent disagrees
 * with the live scheduler. Unknown health alone is not evidence of a stop.
 */
export function schedulerRecoveryCause(
  service: SchedulerServiceStatus | null,
  automation: SchedulerAutomationLookup | null,
): string | null {
  if (service?.intent !== "playing") return null;

  if (
    service.state === "disabled" ||
    service.state === "idle" ||
    service.state === "paused"
  ) {
    return `service:${service.state}`;
  }

  if (service.state === "error") {
    return /factory scheduler service (?:is (?:still starting|not started)|did not start within)/i.test(
      service.reason ?? "",
    )
      ? "service:error:unstarted"
      : null;
  }

  if (!automation) return null;
  if (automation.health === "missing" || automation.health === "disabled" ||
      automation.health === "unhealthy") {
    return `automation:${automation.health}`;
  }
  if (automation.health === "unknown" && automation.reason === "service-unavailable") {
    return "automation:unavailable";
  }
  return null;
}

export interface SchedulerRecoveryObservation {
  readonly prompt: boolean;
  readonly recovered: boolean;
  readonly cause: string | null;
}

type SchedulerRecoveryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function schedulerRecoveryResolved(
  service: SchedulerServiceStatus | null,
  automation: SchedulerAutomationLookup | null,
): boolean {
  if (!service) return false;
  if (service.intent === "paused" || service.intent === null) return true;
  return service.intent === "playing" &&
    (service.state === "playing" || service.state === "waiting" || service.state === "blocked") &&
    automation?.health === "healthy";
}

/**
 * One prompt per continuous recovery incident. A different error message is
 * still the same incident, so focus events cannot turn cancellation or a
 * failed retry into a dialog loop. A healthy observation resets the episode.
 * The workspace-scoped marker survives page remounts without persisting
 * diagnostic text.
 */
export function createSchedulerRecoveryController(
  workspaceId: () => string | undefined = () => undefined,
  storageProvider: () => SchedulerRecoveryStorage | null = () => {
    try {
      return typeof sessionStorage === "undefined" ? null : sessionStorage;
    } catch {
      return null;
    }
  },
) {
  const storageKey = "factory:scheduler-recovery:incident:v1:";
  let incidentActive = false;
  let observedWorkspace: string | undefined;

  const synchronizeWorkspace = () => {
    const workspace = workspaceId();
    if (workspace === observedWorkspace) return workspace;
    observedWorkspace = workspace;
    incidentActive = false;
    if (!workspace) return workspace;
    try {
      incidentActive = storageProvider()?.getItem(`${storageKey}${workspace}`) === "active";
    } catch {
      // Storage is optional. The component lifetime still deduplicates events.
    }
    return workspace;
  };

  const persistIncident = (active: boolean) => {
    const workspace = observedWorkspace;
    if (!workspace) return;
    try {
      const store = storageProvider();
      const key = `${storageKey}${workspace}`;
      if (active) store?.setItem(key, "active");
      else store?.removeItem(key);
    } catch {
      // A blocked session store must not disable scheduler status rendering.
    }
  };

  return {
    observe(
      service: SchedulerServiceStatus | null,
      automation: SchedulerAutomationLookup | null,
    ): SchedulerRecoveryObservation {
      synchronizeWorkspace();
      const cause = schedulerRecoveryCause(service, automation);
      if (!cause) {
        // Unreadable health is not a recovery boundary. Keep an existing
        // incident suppressed until a read proves healthy operation or an
        // intentional non-playing state.
        const recovered = incidentActive && schedulerRecoveryResolved(service, automation);
        if (recovered) {
          incidentActive = false;
          persistIncident(false);
        }
        return { prompt: false, recovered, cause: null };
      }
      if (incidentActive) return { prompt: false, recovered: false, cause };
      incidentActive = true;
      persistIncident(true);
      return { prompt: true, recovered: false, cause };
    },
    reset() {
      synchronizeWorkspace();
      incidentActive = false;
      persistIncident(false);
    },
  };
}
