import "../../test/dom.setup.ts";
import { assert } from "vitest";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type { ControlUiView } from "openclaw/plugin-sdk/control-ui";
import { expect, it, vi } from "vitest";
import { factoryTestHost } from "../../test/host.setup.ts";
import { createViewContext } from "../../test/host.ts";
import { createLazyFactoryPage } from "./lazy-page.ts";

function fixture() {
  const { host } = factoryTestHost();
  const pending = createDeferred<ControlUiView>();
  const load = vi.fn(() => pending.promise);
  const abort = new AbortController();
  const context = { ...createViewContext(host, { boardId: "first" }), signal: abort.signal };
  const container = document.createElement("div");
  const view = createLazyFactoryPage(load);
  return { host, pending, load, abort, context, container, view };
}

it("loads on presentation and mounts synchronously with the latest board context", async () => {
  const { host, pending, load, context, container, view } = fixture();
  const handle = view(container, { ...context, presented: false });
  assert.ok(handle, "lazy handle");
  expect(load).not.toHaveBeenCalled();
  handle.update?.(context);
  expect(container.textContent).toBe("Loading Factory…");
  const next = { ...context, props: { boardId: "second" } };
  handle.update?.(next);
  const page = { update: vi.fn(), focus: vi.fn(), dispose: vi.fn() };
  const mount = vi.fn(() => page);
  handle.focus?.();
  pending.resolve(mount);
  await pending.promise;
  expect(host.ui.invalidate).toHaveBeenCalledOnce();
  expect(mount).not.toHaveBeenCalled();
  handle.update?.(next);
  expect(mount).toHaveBeenCalledExactlyOnceWith(container, next);
  expect(page.focus).toHaveBeenCalledOnce();
  handle.update?.({ ...next, presented: false });
  expect(page.update).toHaveBeenCalledWith({ ...next, presented: false });
  handle.dispose?.();
  handle.dispose?.();
  expect(page.dispose).toHaveBeenCalledOnce();
});

it.each(["dispose", "abort", "hide"] as const)(
  "does not mount after %s during import",
  async (transition) => {
    const { host, pending, context, container, view, abort } = fixture();
    const handle = view(container, context);
    assert.ok(handle, "lazy handle");
    if (transition === "dispose") {
      handle.dispose?.();
    } else if (transition === "abort") {
      abort.abort();
    } else {
      handle.update?.({ ...context, presented: false });
    }
    const mount = vi.fn();
    pending.resolve(mount);
    await pending.promise;
    handle.update?.({ ...context, presented: false });
    expect(mount).not.toHaveBeenCalled();
    if (transition === "hide") {
      handle.update?.(context);
      expect(mount).toHaveBeenCalledOnce();
    } else {
      expect(host.ui.invalidate).not.toHaveBeenCalled();
    }
    handle.dispose?.();
  },
);

it("reports reload guidance for import failures and preserves mount failure retry", async () => {
  const { host, pending, load, context, container, view } = fixture();
  const handle = view(container, context);
  assert.ok(handle, "lazy handle");
  const failure = new Error("chunk unavailable");
  pending.reject(failure);
  await pending.promise.catch(() => {});
  expect(host.ui.invalidate).toHaveBeenCalledOnce();
  expect(() => handle.update?.(context)).toThrow("Check your connection and reload this page.");
  handle.dispose?.();
  const mountFailure = new Error("mount failed");
  load.mockResolvedValue(() => {
    throw mountFailure;
  });
  const retry = view(container, context);
  assert.ok(retry, "retry handle");
  await Promise.resolve();
  expect(load).toHaveBeenCalledTimes(2);
  expect(() => retry.update?.(context)).toThrow(mountFailure);
  retry.dispose?.();
});

it("dismisses the sidebar overlay when the page is entered, not on later updates", () => {
  // The sidebar keeps its overlay until something closes it; a plugin page is
  // reached without the shell's own close path (ob-3i5.33).
  const shell = document.createElement("div");
  shell.className = "shell shell--mobile-nav shell--nav-drawer-open";
  const backdrop = document.createElement("button");
  backdrop.className = "shell-nav-backdrop";
  const onClose = vi.fn();
  backdrop.addEventListener("click", onClose);
  shell.append(backdrop);
  document.body.append(shell);
  try {
    const { pending, context, container, view } = fixture();
    const handle = view(container, { ...context, presented: true });
    assert.ok(handle, "lazy handle");
    expect(onClose).toHaveBeenCalledOnce();

    // Using the drawer while the page is presented must not be dismissed by an
    // unrelated host update.
    shell.classList.add("shell--nav-drawer-open");
    handle.update?.(context);
    expect(onClose).toHaveBeenCalledOnce();

    // Leaving and returning is a new entry: dismiss again.
    handle.update?.({ ...context, presented: false });
    shell.classList.add("shell--nav-drawer-open");
    handle.update?.(context);
    expect(onClose).toHaveBeenCalledTimes(2);
    handle.dispose?.();
    pending.resolve({ update: vi.fn(), focus: vi.fn(), dispose: vi.fn() });
  } finally {
    shell.remove();
  }
});
