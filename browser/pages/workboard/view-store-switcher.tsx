/** @jsxImportSource @solidjs/web */
import { Show } from "solid-js";
import { AppearanceGlyph, SelectPicker } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { ALL_STORES_WORKSPACE_ID, isAllStoresWorkspace } from "../../lib/store-identity.ts";
import type { FactoryStoreSummary } from "../../lib/workboard/types.ts";
import type { FactorySelectOption } from "./workboard-select.ts";

/**
 * ticket: which store the viewer shows (ob-gqo.4).
 *
 * One store at a time. The control only appears when the gateway lists more
 * than one, and it never chooses for the reader: the page selects the saved
 * store or the first listed one on mount, and this control changes that choice.
 */
export function StoreSwitcher(props: {
  stores: readonly FactoryStoreSummary[];
  activeId: string | null;
  onChange?: (workspaceId: string) => void;
}) {
  const label = (store: FactoryStoreSummary) => store.name?.trim() || store.id;
  const description = (store: FactoryStoreSummary) => {
    if (store.availability === "unavailable") {
      return store.availabilityError?.message?.trim() || "Store unavailable; repair it, then refresh.";
    }
    return store.description?.trim() || undefined;
  };
  const options = (): FactorySelectOption[] => [
    {
      value: ALL_STORES_WORKSPACE_ID,
      label: t("factory.allStores"),
      icon: "layers",
    },
    ...props.stores.map((store) => ({
      value: store.id,
      label: label(store),
      ...(description(store) ? { description: description(store) } : {}),
      ...(store.icon?.trim() ? { icon: store.icon.trim() } : {}),
    })),
  ];
  const active = () =>
    isAllStoresWorkspace(props.activeId)
      ? { id: ALL_STORES_WORKSPACE_ID, name: t("factory.allStores"), icon: "layers" }
      : (props.stores.find((store) => store.id === props.activeId) ?? props.stores[0]);
  return (
    <div class="factory-store-switcher">
      <span class="factory-store-switcher__glyph" aria-hidden="true">
        <Show when={active()?.icon?.trim()} fallback={icons.layers}>
          {(icon) => <AppearanceGlyph icon={icon()} color={null} fallback="" />}
        </Show>
      </span>
      <SelectPicker
        value={active()?.id ?? ""}
        options={options()}
        accessibleLabel={t("factory.storeSwitcher")}
        onSelect={(value) => {
          if (value === ALL_STORES_WORKSPACE_ID || props.stores.some((store) => store.id === value)) {
            props.onChange?.(value);
          }
        }}
      />
    </div>
  );
}
