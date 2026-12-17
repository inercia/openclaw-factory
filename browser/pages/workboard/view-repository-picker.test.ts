import "../../test/dom.setup.ts";
import { createComponent, render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { waitForFast } from "../../test/wait-for.ts";
import { RepositoryPicker } from "./view-repository-picker.tsx";

const repositories = [
  { path: "/srv/alpha", label: "workspace/alpha", root: "/srv/workspace" },
  { path: "/srv/beta", label: "workspace/beta", root: "/srv/workspace" },
];

function mount(initial = "", sharedRequest?: ReturnType<typeof vi.fn>) {
  const [value, setValue] = createSignal(initial);
  const request = sharedRequest ?? vi.fn(async () => ({ repositories, boardRepositoryPath: "/srv/alpha" }));
  const container = document.createElement("div");
  document.body.append(container);
  const disposeView = render(
    () =>
      createComponent(RepositoryPicker, {
        workspaceId: "factory",
        get value() {
          return value();
        },
        request,
        onChange: setValue,
      }),
    container,
  );
  flush();
  const dispose = () => {
    disposeView();
    container.remove();
  };
  return { container, dispose, request, value };
}

function pointerdown(target: EventTarget) {
  target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true }));
}

describe("repository picker", () => {
  it("searches discovered repositories and keeps typed paths selectable", async () => {
    const view = mount("/srv/custom");
    await waitForFast(() => expect(view.request).toHaveBeenCalledTimes(1));
    const input = view.container.querySelector<HTMLInputElement>("[role=combobox]")!;
    input.dispatchEvent(new FocusEvent("focus"));
    await waitForFast(() =>
      expect(view.container.querySelectorAll<HTMLElement>("[role=option]")).toHaveLength(2),
    );
    input.value = "beta";
    input.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
    flush();
    expect(view.value()).toBe("beta");
    const options = [...view.container.querySelectorAll<HTMLElement>("[role=option]")];
    expect(options.map((entry) => entry.textContent)).toEqual([
      "workspace/beta/srv/beta",
    ]);
    const custom = [...view.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("Type a path"));
    custom?.click();
    expect(view.value()).toBe("beta");
    view.dispose();
  });

  it("flags a stale value and preselects the board repository when empty", async () => {
    const stale = mount("/srv/old");
    await waitForFast(() =>
      expect(stale.container.querySelector(".factory-repository-picker__stale")).not.toBeNull(),
    );
    stale.dispose();

    const empty = mount();
    await waitForFast(() => expect(empty.value()).toBe("/srv/alpha"));
    empty.dispose();
  });

  it("refreshes discovery explicitly", async () => {
    const view = mount("/srv/alpha");
    await waitForFast(() => expect(view.request).toHaveBeenCalledTimes(1));
    const refresh = view.container.querySelector<HTMLButtonElement>(
      ".factory-repository-picker__refresh",
    )!;
    await waitForFast(() => expect(refresh.disabled).toBe(false));
    refresh.click();
    await waitForFast(() => expect(view.request).toHaveBeenCalledTimes(2));
    expect(view.request.mock.calls.at(-1)?.[1]).toEqual({
      workspaceId: "factory",
      refresh: true,
    });
    view.dispose();
  });

  it("reuses cached data across remounts and keeps the refresh glyph stable", async () => {
    let finishRefresh!: () => void;
    const request = vi.fn(async (_method: string, params?: { refresh?: boolean }) => {
      if (params?.refresh) await new Promise<void>((resolve) => { finishRefresh = resolve; });
      return {
        repositories,
        truncated: false,
        depthReached: 2,
        directoriesVisited: 5,
        elapsedMs: 3,
      };
    });
    const first = mount("/srv/alpha", request);
    await waitForFast(() => expect(request).toHaveBeenCalledTimes(1));
    first.dispose();

    const second = mount("/srv/alpha", request);
    await waitForFast(() =>
      expect(second.container.textContent).toContain("Found 2 repositories; examined through depth 2."),
    );
    expect(request).toHaveBeenCalledTimes(1);
    const refresh = second.container.querySelector<HTMLButtonElement>(
      ".factory-repository-picker__refresh",
    )!;
    refresh.click();
    flush();
    expect(refresh.textContent).toBe("↻");
    expect(refresh.disabled).toBe(true);
    finishRefresh();
    await waitForFast(() => expect(refresh.disabled).toBe(false));
    expect(request).toHaveBeenCalledTimes(2);
    second.dispose();
  });

  it("closes after outside pointer interaction without changing the typed value", async () => {
    const view = mount("/srv/custom");
    await waitForFast(() => expect(view.request).toHaveBeenCalledTimes(1));
    const input = view.container.querySelector<HTMLInputElement>("[role=combobox]")!;
    input.dispatchEvent(new FocusEvent("focus"));
    flush();
    expect(view.container.querySelector("[role=listbox]")).not.toBeNull();
    expect(view.container.querySelector(".factory-repository-picker__custom")).not.toBeNull();

    const outside = document.createElement("button");
    document.body.append(outside);
    pointerdown(outside);
    flush();

    expect(view.container.querySelector("[role=listbox]")).toBeNull();
    expect(view.container.querySelector(".factory-repository-picker__custom")).toBeNull();
    expect(view.value()).toBe("/srv/custom");
    outside.remove();
    view.dispose();
  });

  it("lets internal refresh, option and custom-path actions complete before dismissal", async () => {
    const view = mount("/srv/custom");
    await waitForFast(() => expect(view.request).toHaveBeenCalledTimes(1));
    const input = view.container.querySelector<HTMLInputElement>("[role=combobox]")!;
    const refresh = view.container.querySelector<HTMLButtonElement>(
      ".factory-repository-picker__refresh",
    )!;
    input.dispatchEvent(new FocusEvent("focus"));
    flush();
    await waitForFast(() => expect(view.container.querySelector("[role=option]")).not.toBeNull());
    pointerdown(refresh);
    refresh.click();
    flush();
    expect(view.container.querySelector("[role=listbox]")).not.toBeNull();
    await waitForFast(() => expect(view.request).toHaveBeenCalledTimes(2));

    const option = view.container.querySelector<HTMLButtonElement>("[role=option]")!;
    pointerdown(option);
    option.click();
    flush();
    expect(view.value()).toBe("/srv/alpha");
    expect(view.container.querySelector("[role=listbox]")).toBeNull();

    input.dispatchEvent(new FocusEvent("focus"));
    flush();
    const custom = view.container.querySelector<HTMLButtonElement>(
      ".factory-repository-picker__custom",
    )!;
    pointerdown(custom);
    custom.click();
    flush();
    expect(view.value()).toBe("/srv/alpha");
    expect(view.container.querySelector("[role=listbox]")).toBeNull();
    view.dispose();
  });

  it("closes when keyboard focus leaves and preserves Escape dismissal", () => {
    const view = mount("/srv/custom");
    const input = view.container.querySelector<HTMLInputElement>("[role=combobox]")!;
    const outside = document.createElement("button");
    document.body.append(outside);

    input.focus();
    flush();
    expect(view.container.querySelector("[role=listbox]")).not.toBeNull();
    outside.focus();
    flush();
    expect(view.container.querySelector("[role=listbox]")).toBeNull();

    input.focus();
    flush();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    expect(view.container.querySelector("[role=listbox]")).toBeNull();
    expect(view.value()).toBe("/srv/custom");
    outside.remove();
    view.dispose();
  });

  it("removes document dismissal listeners when an open picker unmounts", () => {
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    const view = mount("/srv/custom");
    const input = view.container.querySelector<HTMLInputElement>("[role=combobox]")!;
    input.focus();
    flush();

    const dismissalListeners = add.mock.calls.filter(
      ([type]) => type === "pointerdown" || type === "focusin",
    );
    expect(dismissalListeners).toHaveLength(2);
    view.dispose();

    for (const [type, listener, options] of dismissalListeners) {
      expect(remove).toHaveBeenCalledWith(type, listener, options);
    }
    expect(() => {
      document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      document.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    }).not.toThrow();
    add.mockRestore();
    remove.mockRestore();
  });
});
