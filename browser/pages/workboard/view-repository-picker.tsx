/** @jsxImportSource @solidjs/web */
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  onCleanup,
} from "solid-js";
import { t } from "../../i18n/index.ts";
import { listen } from "../../lib/listener.ts";
import {
  listDiscoveredRepositories,
  type DiscoveredRepositoryOption,
  type RepositoryListPayload,
} from "../../lib/factory/repository-discovery.ts";

export type { DiscoveredRepositoryOption, RepositoryListPayload } from "../../lib/factory/repository-discovery.ts";

export function RepositoryPicker(props: {
  readonly workspaceId?: string;
  readonly value: string;
  readonly disabled?: boolean;
  readonly request?: (
    method: string,
    params?: unknown,
  ) => Promise<unknown>;
  readonly onChange: (value: string) => void;
  readonly onSubmit?: () => void;
  readonly refreshLabel?: string;
  /** Detail editors must not replace an intentionally blank value while loading. */
  readonly autoSelectBoardRepository?: boolean;
}) {
  const [repositories, setRepositories] = createSignal<readonly DiscoveredRepositoryOption[]>([]);
  const [open, setOpen] = createSignal(false);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");
  const [discovery, setDiscovery] = createSignal<RepositoryListPayload>();
  const [query, setQuery] = createSignal("");
  const optionsId = `factory-repository-picker-options-${createUniqueId()}`;
  let requestId = 0;
  let picker!: HTMLDivElement;

  const load = async (refresh: boolean) => {
    if (!props.request || !props.workspaceId) return;
    const request = ++requestId;
    if (refresh) setLoading(true);
    setError("");
    try {
      const payload = await listDiscoveredRepositories(props.request, props.workspaceId, refresh);
      if (request !== requestId) return;
      const options = Array.isArray(payload.repositories) ? payload.repositories : [];
      setRepositories(options);
      setDiscovery(payload);
      if (
        props.autoSelectBoardRepository !== false &&
        !props.value.trim() &&
        payload.boardRepositoryPath
      ) {
        props.onChange(payload.boardRepositoryPath);
      }
    } catch (cause) {
      if (request !== requestId) return;
      setError(cause instanceof Error ? cause.message : t("factory.repositoryDiscoveryFailed"));
    } finally {
      if (refresh && request === requestId) setLoading(false);
    }
  };

  createEffect(
    () => props.workspaceId,
    (workspaceId) => {
      if (workspaceId) void load(false);
    },
  );
  onCleanup(() => {
    requestId += 1;
  });
  createEffect(open, (isOpen) => {
    if (!isOpen) return;
    const doc = picker.ownerDocument;
    const dismissOutside = (event: Event) => {
      if (!event.composedPath().includes(picker)) {
        setOpen(false);
      }
    };
    const stopPointer = listen(doc, "pointerdown", dismissOutside, true);
    const stopFocus = listen(doc, "focusin", dismissOutside, true);
    return () => {
      stopPointer();
      stopFocus();
    };
  });

  const filtered = createMemo(() => {
    const needle = query().trim().toLocaleLowerCase();
    if (!needle) return repositories();
    return repositories().filter((entry) =>
      `${entry.label} ${entry.path}`.toLocaleLowerCase().includes(needle),
    );
  });
  const stale = createMemo(
    () => Boolean(props.value.trim()) && !repositories().some((entry) => entry.path === props.value.trim()),
  );
  const discoverySummary = createMemo(() => {
    const payload = discovery();
    if (!payload || !Number.isInteger(payload.depthReached)) return "";
    const count = Array.isArray(payload.repositories) ? payload.repositories.length : 0;
    const depth = String(payload.depthReached);
    if (!payload.truncated || !payload.limit) {
      return t("factory.repositoryDiscoverySummary", { count: String(count), depth });
    }
    const cause = payload.limit === "maxDepth"
      ? t("factory.repositoryDiscoveryCauseDepth")
      : payload.limit === "maxResults"
        ? t("factory.repositoryDiscoveryCauseResults")
        : t("factory.repositoryDiscoveryCauseTimeout");
    return t("factory.repositoryDiscoverySummaryTruncated", { count: String(count), depth, cause });
  });

  return (
    <div class="factory-repository-picker" ref={picker}>
      <div class="factory-repository-picker__input-row">
        <input
          class="settings-input factory-repository-picker__input"
          role="combobox"
          aria-label={t("factory.fieldRepository")}
          aria-expanded={open() ? "true" : "false"}
          aria-controls={optionsId}
          autocomplete="off"
          spellcheck="false"
          placeholder={t("factory.repositoryPathPlaceholder")}
          value={props.value}
          disabled={props.disabled}
          onFocus={() => setOpen(true)}
          onInput={(event) => {
            const value = event.currentTarget.value;
            setQuery(value);
            props.onChange(value);
            setOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && props.onSubmit) {
              event.preventDefault();
              props.onSubmit();
            } else if (event.key === "Escape") {
              setOpen(false);
            }
          }}
        />
        <button
          class="btn factory-repository-picker__refresh"
          type="button"
          aria-label={t("factory.refreshRepositories")}
          title={t("factory.refreshRepositories")}
          disabled={props.disabled || loading() || !props.request || !props.workspaceId}
          onClick={() => void load(true)}
        >
          {props.refreshLabel ?? "↻"}
        </button>
      </div>
      <Show when={stale()}>
        <p class="factory-repository-picker__stale" role="status">
          {t("factory.repositoryNotDiscovered")}
        </p>
      </Show>
      <Show when={open()}>
        <div
          class="factory-repository-picker__menu"
          id={optionsId}
          role="listbox"
          aria-label={t("factory.fieldRepository")}
        >
          <For each={filtered()}>
            {(repository) => (
              <button
                class="factory-repository-picker__option"
                type="button"
                role="option"
                aria-selected={repository.path === props.value ? "true" : "false"}
                onClick={() => {
                  props.onChange(repository.path);
                  setQuery("");
                  setOpen(false);
                }}
              >
                <strong>{repository.label}</strong>
                <code>{repository.path}</code>
              </button>
            )}
          </For>
          <button
            class="factory-repository-picker__custom"
            type="button"
            onClick={() => setOpen(false)}
          >
            {t("factory.repositoryTypePath")}
          </button>
        </div>
      </Show>
      <Show when={error()}>
        {(message) => <p class="factory-repository-picker__error" role="alert">{message()}</p>}
      </Show>
      <Show when={discoverySummary()}>
        <p class="factory-repository-picker__truncated" role="status">
          {discoverySummary()}
        </p>
      </Show>
    </div>
  );
}
