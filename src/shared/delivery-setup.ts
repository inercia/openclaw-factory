/**
 * Delivery setup state shared by the Gateway and the Control UI.
 *
 * `src/factory/delivery/delivery-setup.ts` owns the read, seeding and save; the browser
 * renders this state, so only the shape lives here.
 */

import type { DeliveryPolicy } from "./delivery-policy.ts";

export interface DeliverySetupState {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly status: "ready" | "setup_required" | "incompatible";
  readonly policy: DeliveryPolicy;
  readonly revision: string | null;
  readonly initialized: boolean;
  readonly setupReason?: "fresh" | "adoption";
  readonly statusCustom: string;
  readonly problems: readonly string[];
  readonly canSave?: boolean;
  readonly migrationAvailable?: boolean;
  /** Visible first-open seeding outcome; the store remains readable on failure. */
  readonly seedingReason?: string;
}
