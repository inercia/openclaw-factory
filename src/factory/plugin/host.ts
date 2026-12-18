import type { FactoryPromptHookRegistrar } from "../delivery/workflow-guidance.ts";
import type {
  FactoryViewerGatewayHost,
  FactoryViewerRequest,
} from "../gateway/register.ts";
import type { SchedulerRuntimeLike } from "../scheduler/scheduler-host.ts";
import type { NativePrCronChangedEvent } from "../delivery/native-pr-automations.ts";
import type { FactoryArchiveHookRegistrar } from "../delivery/native-session-archive-guard.ts";
import type { FactoryMergeHookRegistrar } from "../delivery/native-pull-request-merge-guard.ts";

export type FactoryCronHookRegistrar = (
  hook: "cron_changed",
  handler: (
    event: NativePrCronChangedEvent,
    ctx: { readonly getCron?: () => unknown },
  ) => void | Promise<void>,
) => unknown;

/** The subset of the plugin API used by the read-only runtime. */
export interface FactoryPluginHost extends FactoryViewerGatewayHost {
  readonly registrationMode: string;
  readonly rootDir?: string;
  readonly source?: string;
  readonly pluginConfig?: Record<string, unknown>;
  readonly logger: { info(message: string): void; warn(message: string): void };
  /** Trusted runtime surface; absent on hosts that cannot run a background service. */
  readonly runtime?: SchedulerRuntimeLike & {
    readonly config?: {
      mutateConfigFile?: (input: {
        readonly afterWrite?: { readonly mode: "auto" | "none"; readonly reason?: string };
        readonly writeOptions?: Record<string, unknown>;
        readonly mutate: (draft: Record<string, unknown>) => unknown | Promise<unknown>;
      }) => Promise<{
        readonly nextConfig?: unknown;
        readonly result?: unknown;
      }>;
      current?: () => {
        readonly agents?: {
          readonly entries?: Readonly<Record<string, unknown>>;
          readonly list?: readonly unknown[];
          readonly defaults?: { readonly systemAgent?: { readonly agentId?: unknown } };
        };
        readonly plugins?: {
          readonly entries?: Readonly<
            Record<string, { readonly config?: unknown } | undefined>
          >;
        };
      };
    };
    readonly state?: {
      openKeyedStoreV2?: (options: {
        readonly namespace: string;
        readonly retention: "retained";
      }) => {
        lookup(key: string): Promise<unknown>;
        register(key: string, value: unknown): Promise<void>;
        delete?: (key: string) => Promise<void>;
        entries?: () => Promise<readonly { readonly key: string; readonly value: unknown }[]>;
      };
    };
  };
  readonly on?: FactoryPromptHookRegistrar &
    FactoryCronHookRegistrar &
    FactoryArchiveHookRegistrar &
    FactoryMergeHookRegistrar;
  readonly registerService?: (service: {
    readonly id: string;
    readonly apiVersion: 2;
    readonly start: (ctx: any) => void | Promise<void>;
    readonly stop?: (ctx?: any) => void | Promise<void>;
    readonly reload?: { readonly configPrefixes: readonly string[] };
  }) => void;
  readonly lifecycle?: { onDispose(dispose: () => void | Promise<void>): () => void };
  readonly session?: {
    readonly controls?: {
      registerControlUiDescriptor(descriptor: FactoryControlUiDescriptor): void;
    };
    readonly state?: {
      registerSessionExtension(extension: FactorySessionExtensionRegistration): void;
    };
  };
}

/**
 * OpenClaw can load a plugin to inspect metadata, discover tools or prepare a
 * replacement without subsequently starting the Gateway services. Only a full
 * registration with the trusted runtime surface may own process-global
 * Factory bindings.
 */
export function isFactoryLiveGatewayHost(api: FactoryPluginHost): boolean {
  return api.registrationMode === "full" && api.runtime !== undefined;
}

export const FACTORY_TICKET_NAMESPACE = "ticket";

export interface FactoryControlUiDescriptor {
  readonly surface: "tab";
  readonly id: string;
  readonly label: string;
  readonly slug: string;
  readonly icon: string;
  readonly group: "control";
  readonly requiredScopes: readonly string[];
}

export function registerFactoryControlUiDescriptor(api: FactoryPluginHost): boolean {
  const controls = api.session?.controls;
  if (!controls || typeof controls.registerControlUiDescriptor !== "function") return false;
  controls.registerControlUiDescriptor({
    surface: "tab",
    id: "factory",
    label: "Factory",
    slug: "factory",
    icon: "factory",
    group: "control",
    requiredScopes: ["operator.read"],
  });
  return true;
}

export interface FactorySessionExtensionRegistration {
  readonly namespace: string;
  readonly description: string;
  readonly project?: (ctx: {
    readonly sessionKey: string;
    readonly sessionId?: string;
    readonly state: unknown;
  }) => unknown;
  readonly cleanup?: (ctx: {
    readonly reason: "disable" | "reset" | "delete" | "restart";
    readonly sessionKey?: string;
  }) => void | Promise<void>;
}

export function registerFactorySessionExtension(
  api: FactoryPluginHost,
  isCurrent: () => boolean = () => true,
): boolean {
  const register = api.session?.state?.registerSessionExtension;
  if (typeof register !== "function") return false;
  register.call(api.session?.state, {
    namespace: FACTORY_TICKET_NAMESPACE,
    description: "Ticket this session was started for, with workspace identity and launch provenance.",
    project: ({ state }) => isCurrent() ? state ?? undefined : undefined,
  });
  return true;
}

interface FactoryGatewayBindingState {
  readonly handlers: Map<
    string,
    (request: FactoryViewerRequest) => Promise<void> | void
  >;
  retired: boolean;
}

interface FactoryGatewayRuntimeSlot {
  active?: FactoryGatewayBindingState;
}

const FACTORY_GATEWAY_RUNTIME = Symbol.for("openclaw.factory.gateway-runtime");

function gatewayRuntimeSlot(): FactoryGatewayRuntimeSlot {
  const root = globalThis as unknown as Record<PropertyKey, FactoryGatewayRuntimeSlot>;
  return (root[FACTORY_GATEWAY_RUNTIME] ??= {});
}

/**
 * OpenClaw may retain a registered Gateway method while a replacement plugin
 * generation is prepared. Route that retained wrapper to the current binding
 * instead of allowing it to keep invoking maps from the retired generation.
 */
export function createFactoryGatewayBinding(api: FactoryPluginHost): {
  readonly api: FactoryPluginHost;
  readonly activate: () => void;
  readonly current: () => boolean;
  readonly viable: () => boolean;
  readonly retire: () => void;
} {
  const binding: FactoryGatewayBindingState = { handlers: new Map(), retired: false };
  const gatewayApi = Object.create(api) as FactoryPluginHost;
  Object.defineProperty(gatewayApi, "registerGatewayMethod", {
    value: (
      method: string,
      handler: (request: FactoryViewerRequest) => Promise<void> | void,
      options?: { readonly scope?: string },
    ) => {
      binding.handlers.set(method, handler);
      api.registerGatewayMethod.call(
        api,
        method,
        async (request) => {
          const current = gatewayRuntimeSlot().active;
          const selected = current && !current.retired
            ? current.handlers.get(method)
            : undefined;
          if (!selected) {
            request.respond(false, undefined, {
              code: "UNAVAILABLE",
              message: "Factory runtime is not ready; reload the Factory plugin after the current transition completes",
            });
            return;
          }
          await selected(request);
        },
        options,
      );
    },
  });
  return {
    api: gatewayApi,
    activate() {
      if (binding.retired) return;
      const previous = gatewayRuntimeSlot().active;
      if (previous && previous !== binding) previous.retired = true;
      gatewayRuntimeSlot().active = binding;
    },
    current: () => gatewayRuntimeSlot().active === binding && !binding.retired,
    viable: () => !binding.retired,
    retire() {
      binding.retired = true;
      if (gatewayRuntimeSlot().active === binding) delete gatewayRuntimeSlot().active;
    },
  };
}
