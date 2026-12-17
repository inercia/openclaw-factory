export type ToastRetention = "until_seen" | "ephemeral";

export const EPHEMERAL_TOAST_RETENTION_MS = 15 * 60_000;

export function toastEventAt(value: number | string | undefined, fallback = Date.now()): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return fallback;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function isToastExpired(
  retention: ToastRetention,
  eventAt: number,
  now = Date.now(),
): boolean {
  return retention === "ephemeral" && now >= eventAt + EPHEMERAL_TOAST_RETENTION_MS;
}
