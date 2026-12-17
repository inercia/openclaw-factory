/**
 * Single-flight gate between the automatic scheduler and one-shot Next.
 *
 * Both paths mutate the same tracked-ticket set and the same launch reservations,
 * and both can create a session. Exactly one of them may be inside a pass at a
 * time, otherwise two selections read the same free slot.
 *
 * This is a decision lock, not a queue: a caller that finds the gate held is
 * refused. Waiting would turn an old click into a launch the operator no longer
 * expects, so the refusal is the honest answer.
 */

export type LaunchOwner = "automatic" | "next";

export interface LaunchGate {
  /** Who holds the gate now, if anyone. */
  holder(): LaunchOwner | undefined;
  /** false when someone else holds it; a held gate is never stolen. */
  tryAcquire(owner: LaunchOwner): boolean;
  /** Only the current holder may release it. */
  release(owner: LaunchOwner): void;
}

export function createLaunchGate(): LaunchGate {
  let holder: LaunchOwner | undefined;
  return {
    holder: () => holder,
    tryAcquire(owner) {
      if (holder !== undefined) return false;
      holder = owner;
      return true;
    },
    release(owner) {
      if (holder === owner) holder = undefined;
    },
  };
}
