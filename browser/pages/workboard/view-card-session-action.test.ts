import "../../test/dom.setup.ts";
import { render } from "@solidjs/web";
import { createComponent, flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { workboardCss } from "../../styles/workboard.test-source.ts";
import { loadMessages } from "../../i18n/locales.ts";
import type { BoardGetParams } from "@openclaw/gateway-protocol";
import { createFactoryCard, createGatewaySession } from "../../lib/workboard/test/index-helpers.ts";
import { factoryTestHost } from "../../test/host.setup.ts";
import { getCardActionState, OpenSessionCardAction } from "./view-card-actions.tsx";
import { createFactoryRenderProps, createLoadedFactoryState } from "./view.test-support.ts";

const target: BoardGetParams = { sessionKey: "agent:writer:linked", agentId: "writer" };

function ticketExtension(
  role: "primary" | "reviewer" | "integrator",
  workspaceId = "alpha",
) {
  return [{
    pluginId: "factory",
    namespace: "ticket",
    value: {
      schemaVersion: 1,
      workspaceId,
      ticketId: "card-1",
      role,
      startedAt: "",
    },
  }];
}

afterEach(() => {
  document.body.replaceChildren();
  Object.assign(factoryTestHost().host, { locale: "en" });
});

// The shared session control renders through the i18n label, so the ordinary
// button and the quiet heading link must both read "Session" and hand the exact
// resolved BoardGetParams to onOpenSession.
function renderAction(
  options: {
    quiet?: boolean;
    busy?: boolean;
    session?: BoardGetParams;
    create?: boolean;
    disabled?: boolean;
    title?: string;
    description?: string;
  } = {},
) {
  const onOpenSession = vi.fn();
  const onCreate = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const dispose = render(
    () =>
      createComponent(OpenSessionCardAction, {
        factory: { onOpenSession } as never,
        session: "session" in options ? options.session : target,
        ...(options.create ? { onCreate } : {}),
        options: {
          quiet: options.quiet,
          busy: options.busy,
          disabled: options.disabled,
          title: options.title,
          description: options.description,
        },
      }),
    container,
  );
  flush();
  return { container, onOpenSession, onCreate, dispose };
}

it("labels the ordinary action Session and opens its exact target", () => {
  const { container, onOpenSession, dispose } = renderAction();
  const button = container.querySelector<HTMLButtonElement>('button[aria-label="Session"]');
  expect(button?.textContent?.trim()).toBe("Session");
  button?.click();
  expect(onOpenSession).toHaveBeenCalledTimes(1);
  expect(onOpenSession).toHaveBeenCalledWith(target);
  dispose();
});

it("labels the quiet link Session and opens its exact target", () => {
  const { container, onOpenSession, dispose } = renderAction({ quiet: true });
  const link = container.querySelector<HTMLButtonElement>(".factory-detail__session-link");
  expect(link?.textContent?.trim()).toBe("Session");
  link?.click();
  expect(onOpenSession).toHaveBeenCalledTimes(1);
  expect(onOpenSession).toHaveBeenCalledWith(target);
  dispose();
});

it("renders no session action without a resolved target or creation", () => {
  const { container, dispose } = renderAction({ session: undefined });
  expect(container.querySelector("button")).toBeNull();
  dispose();
});

it("offers creation with the same label and its own icon when nothing is linked", () => {
  const { container, onCreate, onOpenSession, dispose } = renderAction({
    session: undefined,
    create: true,
  });
  const button = container.querySelector<HTMLButtonElement>('button[aria-label="Session"]');
  expect(button?.textContent?.trim()).toBe("Session");
  // The plus distinguishes "create and open" from the plain Session icon.
  expect(button?.querySelectorAll("path")).toHaveLength(2);
  button?.click();
  expect(onCreate).toHaveBeenCalledTimes(1);
  expect(onOpenSession).not.toHaveBeenCalled();
  dispose();
});

it("opens the linked session without offering or calling creation", () => {
  const { container, onCreate, onOpenSession, dispose } = renderAction();
  const button = container.querySelector<HTMLButtonElement>('button[aria-label="Session"]');
  expect(button?.querySelectorAll("path")).toHaveLength(1);
  button?.click();
  expect(onOpenSession).toHaveBeenCalledWith(target);
  expect(onCreate).not.toHaveBeenCalled();
  dispose();
});

it.each([false, true])("localizes the session action to Sesión in Spanish (create: %s)", async (create) => {
  Object.assign(factoryTestHost().host, { locale: "es" });
  await loadMessages("es");
  const { container, dispose } = renderAction({
    ...(create ? { session: undefined, create: true } : {}),
  });
  const button = container.querySelector<HTMLButtonElement>(".btn");
  expect(button?.textContent?.trim()).toBe("Sesión");
  dispose();
});

it("keeps Session visible while an unavailable reason is in its tooltip and description", () => {
  const reason = "Writes are disabled";
  const { container, dispose } = renderAction({
    session: undefined,
    create: true,
    disabled: true,
    title: reason,
    description: reason,
  });
  const button = container.querySelector<HTMLButtonElement>("button")!;
  expect(button.textContent?.trim()).toBe("Session");
  expect(button.disabled).toBe(true);
  expect(button.title).toBe(reason);
  expect(button.getAttribute("aria-description")).toBe(reason);
  dispose();
});

it.each([false, true])("shows an accessible busy ring in the %s quiet variant", (quiet) => {
  const { container, onOpenSession, dispose } = renderAction({ quiet, busy: true });
  const button = container.querySelector<HTMLButtonElement>('button[aria-label="Session"]');
  expect(button?.getAttribute("aria-busy")).toBe("true");
  expect(button?.querySelector(".session-run-spinner")).not.toBeNull();
  expect(button?.disabled).toBe(false);
  button?.click();
  expect(onOpenSession).toHaveBeenCalledWith(target);
  dispose();
});

it("applies the real masked spinner artwork and motion to a Session action", () => {
  const style = document.createElement("style");
  style.textContent = workboardCss;
  document.head.append(style);
  const { container, dispose } = renderAction({ quiet: true, busy: true });
  const spinner = container.querySelector<HTMLElement>(".session-run-spinner")!;
  const computed = getComputedStyle(spinner);
  expect(computed.display).toBe("inline-block");
  expect(computed.width).toBe("12px");
  expect(computed.height).toBe("12px");
  expect(computed.animationName).toBe("btn-spinner-spin");
  expect(computed.animationDuration).toBe("1.6s");
  const artwork = [...style.sheet!.cssRules].find((rule): rule is CSSStyleRule =>
    "selectorText" in rule &&
    String(rule.selectorText).includes(".factory-detail__session-link > .session-run-spinner") &&
    String(rule.selectorText).endsWith("::before")
  );
  expect(artwork?.style.getPropertyValue("content")).toBe('""');
  expect(artwork?.style.getPropertyValue("mask")).toContain("--spinner-mask");
  dispose();
  style.remove();
});

it.each([
  [{ hasActiveRun: true, status: "running" }, true],
  [{ hasActiveRun: false, status: "queued" }, true],
  [{ hasActiveRun: false, status: "running" }, true],
  [{ hasActiveRun: false, status: "done" }, false],
  [{ hasActiveRun: undefined, status: "idle" }, false],
] as const)("derives linked session activity conservatively", (sessionState, busy) => {
  const { host } = createLoadedFactoryState();
  const card = createFactoryCard({ sessionKey: target.sessionKey });
  const session = createGatewaySession({ key: target.sessionKey, ...sessionState });
  const props = createFactoryRenderProps(host, { sessions: [session] });
  const action = getCardActionState(props, card);
  expect(action.sessionBusy).toBe(busy);
  expect(action.live).toBe(busy);
});

it("aggregates exact ticket roles independently of roster order and opens the primary", () => {
  const { host, state } = createLoadedFactoryState();
  state.workspaceId = "alpha";
  const card = createFactoryCard();
  const primary = createGatewaySession({
    key: "agent:writer:primary",
    hasActiveRun: false,
    status: "idle",
    pluginExtensions: ticketExtension("primary"),
  });
  const reviewer = createGatewaySession({
    key: "agent:writer:reviewer",
    hasActiveRun: false,
    hasActiveSubagentRun: true,
    status: "done",
    pluginExtensions: ticketExtension("reviewer"),
  });
  const foreign = createGatewaySession({
    key: "agent:writer:foreign-reviewer",
    hasActiveRun: true,
    status: "running",
    pluginExtensions: ticketExtension("reviewer", "beta"),
  });
  for (const sessions of [[reviewer, foreign, primary], [primary, reviewer, foreign]]) {
    const action = getCardActionState(createFactoryRenderProps(host, { sessions }), card);
    expect(action.sessionTarget).toEqual({ sessionKey: primary.key });
    expect(action.sessionRunState).toBe("active");
    expect(action.sessionBusy).toBe(true);
  }
});

it("does not turn an unknown additive role into active or quiet", () => {
  const { host, state } = createLoadedFactoryState();
  state.workspaceId = "alpha";
  const card = createFactoryCard();
  const sessions = [
    createGatewaySession({
      key: "agent:writer:primary",
      hasActiveRun: false,
      status: "idle",
      pluginExtensions: ticketExtension("primary"),
    }),
    createGatewaySession({
      key: "agent:writer:reviewer",
      hasActiveRun: undefined,
      status: undefined,
      pluginExtensions: ticketExtension("reviewer"),
    }),
  ];
  const action = getCardActionState(createFactoryRenderProps(host, { sessions }), card);
  expect(action.sessionRunState).toBe("unknown");
  expect(action.sessionBusy).toBe(false);
});
