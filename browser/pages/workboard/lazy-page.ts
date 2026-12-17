import type { ControlUiView } from "openclaw/plugin-sdk/control-ui";
import { t } from "../../i18n/index.ts";
import { dismissSidebarOverlay } from "./host-drawer.ts";

export function createLazyFactoryPage(load: () => Promise<ControlUiView>): ControlUiView {
  return (container, initialContext) => {
    let context = initialContext;
    let mount: ControlUiView | undefined;
    let handle: ReturnType<ControlUiView>;
    let loading = false;
    let mounted = false;
    let disposed = false;
    let failure: { error: unknown } | undefined;
    let focusPending = false;
    let presentedBefore = false;
    let loadingElement: HTMLDivElement | undefined;
    const alive = () => !disposed && !context.signal.aborted;
    const focus = () => {
      handle?.focus?.();
    };
    const update = () => {
      if (!alive()) {
        return;
      }
      // Entering the page from the sidebar leaves the host's overlay open over
      // it; dismiss it once per presentation, never while the person is using
      // the drawer on this page (ob-3i5.33).
      if (context.presented && !presentedBefore) {
        dismissSidebarOverlay();
      }
      presentedBefore = context.presented;
      if (failure) {
        throw failure.error;
      }
      if (mounted) {
        handle?.update?.(context);
      } else if (context.presented) {
        if (mount) {
          // Mount inside the host's synchronous update: its failure path aborts
          // partial views and supplies retry. Async completions never own a view.
          loadingElement?.remove();
          loadingElement = undefined;
          handle = mount(container, context);
          mounted = true;
          if (focusPending) {
            focus();
          }
        } else {
          if (!loadingElement) {
            loadingElement = document.createElement("div");
            loadingElement.setAttribute("role", "status");
            container.append(loadingElement);
          }
          loadingElement.textContent = t("factory.widget.loading");
          if (!loading) {
            loading = true;
            void load().then(
              (view) => {
                if (alive()) {
                  mount = view;
                  context.host.ui.invalidate();
                }
              },
              (error: unknown) => {
                if (alive()) {
                  // Browsers can retain failed module fetches across remounts.
                  // Keep the cause for diagnostics and name the document recovery.
                  failure = { error: new Error(t("factory.pageLoadFailed"), { cause: error }) };
                  context.host.ui.invalidate();
                }
              },
            );
          }
        }
      }
    };
    update();
    return {
      update(next) {
        context = next;
        if (!context.presented) {
          focusPending = false;
        }
        update();
      },
      focus() {
        if (alive() && context.presented) {
          focusPending = true;
          if (mounted) {
            focus();
          }
        }
      },
      dispose() {
        if (disposed) {
          return;
        }
        disposed = true;
        handle?.dispose?.();
        loadingElement?.remove();
        loadingElement = undefined;
      },
    };
  };
}
