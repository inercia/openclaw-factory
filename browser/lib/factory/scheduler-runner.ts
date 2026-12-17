/**
 * Scheduler runner: the loop the toolbar starts (ob-3i5.26.5).
 *
 * It owns no policy: the coordinator decides, the executor launches, and this
 * module only repeats that pair on a bounded schedule while the operator has it
 * playing. Three properties matter:
 *
 * - Pause stops new work immediately and never cancels a launch in flight.
 * - Exhaustion stops the timer instead of spinning; Play evaluates again.
 * - Timers are never left behind: pause and dispose clear them.
 */

import type { ExecutorOutcome, OrderSource } from "./scheduler-executor.ts";

export type RunnerStatus = "idle" | "playing" | "paused" | "exhausted" | "error";

export interface RunnerState {
  readonly status: RunnerStatus;
  readonly reason?: string;
  readonly launches: number;
}

export interface SchedulerRunnerOptions {
  readonly orders: OrderSource;
  readonly pass: () => Promise<ExecutorOutcome>;
  readonly pollMs: number;
  readonly onChange?: (state: RunnerState) => void;
}

export interface SchedulerRunner {
  play(): void;
  pause(): void;
  state(): RunnerState;
  dispose(): void;
}

export function createSchedulerRunner(options: SchedulerRunnerOptions): SchedulerRunner {
  let status: RunnerStatus = "idle";
  let reason: string | undefined;
  let launches = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let running = false;

  const emit = () => options.onChange?.({ status, reason, launches });

  const stopTimer = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };

  const schedule = () => {
    stopTimer();
    if (disposed || status !== "playing") return;
    timer = setTimeout(() => void tick(), options.pollMs);
  };

  const tick = async () => {
    if (disposed || status !== "playing" || running) return;
    running = true;
    try {
      const outcome = await options.pass();
      launches += outcome.launched.length;
      if (outcome.state === "error") {
        // A pass that could not read readiness is not exhaustion and not a
        // transient warning: stop and show the reason so nothing is guessed.
        status = "error";
        reason = outcome.reason ?? "scheduler failed";
        stopTimer();
      } else if (outcome.state === "exhausted") {
        status = "exhausted";
        reason = outcome.reason ?? "no eligible ticket";
        stopTimer();
      } else if (outcome.failed.length) {
        // A failure is not a fatal state: the executor already backs off per ticket.
        reason = outcome.failed[0]?.reason;
      } else {
        reason = outcome.reason;
      }
    } catch (error) {
      status = "error";
      reason = error instanceof Error && error.message ? error.message : "scheduler failed";
      stopTimer();
    } finally {
      running = false;
      emit();
      schedule();
    }
  };

  return {
    play() {
      if (disposed || status === "playing") return;
      status = "playing";
      reason = undefined;
      emit();
      void tick();
    },
    pause() {
      if (disposed) return;
      status = "paused";
      stopTimer();
      emit();
    },
    state: () => ({ status, reason, launches }),
    dispose() {
      disposed = true;
      stopTimer();
    },
  };
}
