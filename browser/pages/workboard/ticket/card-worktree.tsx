/** @jsxImportSource @solidjs/web */
import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { GatewaySessionRow } from "../../../api/types.ts";
import { t } from "../../../i18n/index.ts";
import { workspaceForId } from "../../../lib/store-identity.ts";
import type { FactoryCard } from "../../../lib/workboard/types.ts";
import { factoryViewState, type FactoryProps } from "../view-helpers.tsx";

type WorktreeCheck =
  | { readonly status: "checking" }
  | { readonly status: "ok" }
  | { readonly status: "invalid"; readonly detail?: string }
  | { readonly status: "unavailable" };

/**
 * The worktree a ticket records, shown with the same verifier Start uses
 * (ob-3i5.80). A recorded path is never hidden when it fails: the row stays and
 * names the problem, because the ticket still declares it.
 */
export function WorktreeDetailRow(props: {
  factory: FactoryProps;
  card: FactoryCard;
  session?: GatewaySessionRow | null;
  legacy?: boolean;
}) {
  const state = factoryViewState(() => props.factory);
  const factory = () => props.card.metadata?.tickets;
  const managedPath = () => props.session?.worktree?.repoRoot;
  const managedBranch = () => props.session?.worktree?.branch;
  const path = () => factory()?.worktree;
  const branch = () => factory()?.worktreeBranch;
  const managedIntent = () => factory()?.worktreeMode === "managed";
  const [check, setCheck] = createSignal<WorktreeCheck | undefined>();
  const [copyHint, setCopyHint] = createSignal<"idle" | "copied" | "manual">("idle");
  let pathElement: HTMLElement | undefined;
  let copyReset: ReturnType<typeof setTimeout> | undefined;
  const settleCopy = (next: "copied" | "manual") => {
    setCopyHint(next);
    if (copyReset) clearTimeout(copyReset);
    copyReset = setTimeout(() => setCopyHint("idle"), 2000);
  };
  onCleanup(() => {
    if (copyReset) clearTimeout(copyReset);
  });

  const inspectionKey = createMemo(() => JSON.stringify([
    path(),
    branch(),
    props.legacy !== false,
    workspaceForId(props.card.id, state().workspaceId, state().stores),
  ]));
  createEffect(inspectionKey, () => {
      const value = path();
      const recordedBranch = branch();
      const showLegacy = props.legacy !== false;
      const workspaceId = workspaceForId(props.card.id, state().workspaceId, state().stores);
      const gateway = props.factory.requestGateway;
      if (!showLegacy || !value) {
        setCheck(undefined);
        return;
      }
      if (!gateway || !workspaceId) {
        setCheck({ status: "unavailable" });
        return;
      }
      let stale = false;
      setCheck({ status: "checking" });
      void gateway("factory.viewer.worktrees.inspect", {
        workspaceId,
        worktree: value,
        ...(recordedBranch ? { branch: recordedBranch } : {}),
      })
        .then((payload) => {
          if (stale) return;
          const result = payload as { ok?: unknown; detail?: unknown } | undefined;
          setCheck(
            result?.ok === true
              ? { status: "ok" }
              : {
                  status: "invalid",
                  ...(typeof result?.detail === "string" && result.detail
                    ? { detail: result.detail }
                    : {}),
                },
          );
        })
        .catch(() => {
          if (!stale) setCheck({ status: "unavailable" });
        });
      onCleanup(() => {
        stale = true;
      });
  });

  const invalidWorktreeDetail = () => {
    const current = check();
    return current?.status === "invalid" ? current.detail : undefined;
  };

  const copyPath = async (value: string) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(value);
      settleCopy("copied");
    } catch {
      const selection = window.getSelection();
      if (selection && pathElement) {
        const range = document.createRange();
        range.selectNodeContents(pathElement);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      settleCopy("manual");
    }
  };

  const PathButton = (buttonProps: { value: string }) => (
    <button
      type="button"
      class="btn factory-detail__worktree-copy"
      aria-label={t("factory.copyWorktreeLabel", { path: buttonProps.value })}
      onClick={() => void copyPath(buttonProps.value)}
    >
      {copyHint() === "copied" ? t("factory.copied") : t("factory.copyIdHint")}
    </button>
  );

  return (
    <>
      <Show when={managedPath()}>
        {(value) => (
          <div class="factory-detail__row factory-detail__worktree factory-detail__worktree--managed">
            <span>{t("factory.fieldManagedWorktree")}</span>
            <div class="factory-detail__worktree-value">
              <div class="factory-detail__worktree-line">
                <code class="factory-detail__worktree-path" title={value()}>
                  {value()}
                </code>
                <PathButton value={value()} />
              </div>
              <Show when={managedBranch()}>
                {(recorded) => (
                  <span class="factory-chip factory-detail__worktree-branch" title={recorded()}>
                    {recorded()}
                  </span>
                )}
              </Show>
            </div>
          </div>
        )}
      </Show>
      <Show when={props.legacy !== false && path()}>
        {(value) => (
          <div class={["factory-detail__row", "factory-detail__worktree", "factory-detail__worktree--legacy", check()?.status === "invalid" ? "is-invalid" : ""]}>
            <span>{t("factory.fieldLegacyWorktree")}</span>
            <div class="factory-detail__worktree-value">
              <div class="factory-detail__worktree-line">
                <code
                  class="factory-detail__worktree-path"
                  title={value()}
                  ref={(element) => {
                    pathElement = element;
                  }}
                >
                  {value()}
                </code>
                <PathButton value={value()} />
              </div>
              <Show when={branch()}>
                {(recorded) => (
                  <span class="factory-chip factory-detail__worktree-branch" title={recorded()}>
                    {recorded()}
                  </span>
                )}
              </Show>
              <Show when={managedIntent()}>
                <p class="factory-detail__worktree-warning" role="status">
                  {t("factory.legacyWorktreeIgnored")}
                </p>
              </Show>
              <Show when={check()?.status === "invalid"}>
                <p class="factory-detail__worktree-warning" role="status">
                  {t("factory.worktreeInvalid", {
                    path: value(),
                    detail: invalidWorktreeDetail() ?? "the recorded path is not a usable git worktree",
                  })}
                </p>
              </Show>
              <Show when={check()?.status === "unavailable"}>
                <p class="factory-detail__worktree-warning" role="status">
                  {t("factory.worktreeUnverifiable", { path: value() })}
                </p>
              </Show>
            </div>
          </div>
        )}
      </Show>
    </>
  );
}
