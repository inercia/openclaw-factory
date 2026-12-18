import type { FactoryPluginConfig } from "./config.ts";
import type { FactoryPluginHost } from "./host.ts";
import type { FactoryRepository } from "../store/repository.ts";
import type { WorkspaceRegistry } from "../store/workspaces.ts";
import {
  FactoryStoreBootstrap,
  FactoryStoreBootstrapError,
} from "../store/bootstrap.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mutableRecord(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  const current = parent[key];
  if (current !== undefined && !isRecord(current)) {
    throw new FactoryStoreBootstrapError(
      "configuration_unavailable",
      `The Gateway configuration field ${key} is invalid.`,
    );
  }
  const record = (current as Record<string, unknown> | undefined) ?? {};
  parent[key] = record;
  return record;
}

function readFactoryConfigSection(config: unknown): Record<string, unknown> | undefined {
  if (!isRecord(config)) return undefined;
  const plugins = config.plugins;
  if (!isRecord(plugins)) return undefined;
  const entries = plugins.entries;
  if (!isRecord(entries)) return undefined;
  const factory = entries.factory;
  if (!isRecord(factory)) return undefined;
  const pluginConfig = factory.config;
  if (!isRecord(pluginConfig)) return undefined;
  const workspaces = pluginConfig.workspaces;
  return isRecord(workspaces) ? workspaces : undefined;
}

export function composeFactoryStoreBootstrap(input: {
  readonly api: FactoryPluginHost;
  readonly config: FactoryPluginConfig;
  readonly registry: WorkspaceRegistry;
  readonly repository: FactoryRepository;
  readonly stateRoot: string;
  readonly doltExecutable: string;
}): FactoryStoreBootstrap | undefined {
  const configApi = input.api.runtime?.config;
  if (!configApi?.mutateConfigFile) return undefined;
  return new FactoryStoreBootstrap({
    stateRoot: input.stateRoot,
    executable: input.config.executable,
    doltExecutable: input.doltExecutable,
    ...(input.config.store?.defaultRoot ? { defaultRoot: input.config.store.defaultRoot } : {}),
    configuredWorkspaceIds: () => input.registry.configuredIds(),
    verifyConfigured: async (workspaceId) => {
      await input.registry.verify(workspaceId, input.repository);
      const result = await input.repository.readFresh(workspaceId, { command: "list" });
      if (!result.ok || !Array.isArray(result.value)) {
        throw new FactoryStoreBootstrapError(
          "store_invalid",
          "A configured Factory store could not be read.",
        );
      }
    },
    mutateConfig: async ({ workspaceId, root }) => {
      let mutation: Awaited<ReturnType<NonNullable<typeof configApi.mutateConfigFile>>>;
      try {
        mutation = await configApi.mutateConfigFile!({
          afterWrite: { mode: "auto" },
          mutate: (draft) => {
            const plugins = mutableRecord(draft, "plugins");
            const entries = mutableRecord(plugins, "entries");
            const factory = mutableRecord(entries, "factory");
            const pluginConfig = mutableRecord(factory, "config");
            const workspaces = pluginConfig.workspaces;
            if (isRecord(workspaces) && Object.keys(workspaces).length) {
              throw new FactoryStoreBootstrapError(
                "configuration_changed",
                "Factory workspace configuration changed during setup; refresh and retry.",
              );
            }
            pluginConfig.workspaces = { [workspaceId]: root };
          },
        });
      } catch (error) {
        if (error instanceof FactoryStoreBootstrapError) throw error;
        throw new FactoryStoreBootstrapError(
          "configuration_unavailable",
          "The Gateway could not persist the default Factory workspace.",
        );
      }
      const persisted = readFactoryConfigSection(mutation.nextConfig);
      if (!persisted || persisted[workspaceId] !== root) {
        throw new FactoryStoreBootstrapError(
          "configuration_unavailable",
          "The Gateway did not persist the default Factory workspace.",
        );
      }
    },
  });
}
