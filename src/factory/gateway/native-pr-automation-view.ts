import type { PrObservationEntry } from "../scheduler/pr-observation-store.ts";
import { readNativePrAutomationBlockReasons } from "../delivery/native-pr-automation-status.ts";

type NativeAutomationStatus = "absent" | "enabled" | "disabled" | "unknown";

export function nativeAutomationView(
  state: NativeAutomationStatus | undefined,
): { readonly state: NativeAutomationStatus; readonly owner: "openclaw" | "factory" } {
  const resolved = state ?? "unknown";
  return {
    state: resolved,
    owner: resolved === "enabled" || resolved === "unknown" ? "openclaw" : "factory",
  };
}

export function nativePrAutomationDeliveryView(input: {
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly hasPublication: boolean;
  readonly observation?: PrObservationEntry;
}): {
  readonly autoFix: ReturnType<typeof nativeAutomationView>;
  readonly autoMerge: ReturnType<typeof nativeAutomationView>;
  readonly autoArchive: ReturnType<typeof nativeAutomationView>;
  readonly lastBlockReasons?: Partial<Record<"autoMerge" | "autoArchive", string>>;
} | undefined {
  if (!input.hasPublication) return undefined;
  const lastBlockReasons = readNativePrAutomationBlockReasons(input.workspaceId, input.ticketId);
  return {
    autoFix: nativeAutomationView(input.observation?.nativeAutoFix),
    autoMerge: nativeAutomationView(input.observation?.nativeAutoMerge),
    autoArchive: nativeAutomationView(input.observation?.nativeAutoArchive),
    ...(Object.keys(lastBlockReasons).length ? { lastBlockReasons } : {}),
  };
}
