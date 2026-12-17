/** Test helper: a repository over a stub reader, with a no-op writer. */
import { createFactoryRepository, type FactoryRepository } from "../store/repository.ts";
import type { FactoryStoreReader } from "../store/workspaces.ts";
import { storeClientFor } from "./store-client.ts";

export function repositoryFor(reader: FactoryStoreReader): FactoryRepository {
  return createFactoryRepository({ client: storeClientFor(reader) });
}
