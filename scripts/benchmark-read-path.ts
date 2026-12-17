/** Exercises the real viewer handlers; the three clients use the browser bulk adapter. */
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

import { requestDeliveryRequirementsBulk } from "../browser/lib/workboard/delivery-requirements.ts";
import { registerFactoryViewerGateway, type FactoryViewerRequest } from "../src/factory/gateway/register.ts";
import { createHttpStoreClient } from "../src/factory/store/http-store.ts";
import { ReadPathMetrics } from "../src/factory/store/read-path-metrics.ts";
import { createCachedFactoryRepository } from "../src/factory/store/repository.ts";
import { FactorySnapshotService } from "../src/factory/store/snapshots.ts";
import { createCliStoreClient, createReadOnlyStoreClient } from "../src/factory/store/store-client.ts";
import { createTicketOperations } from "../src/factory/delivery/ticket-operations.ts";
import { WorkspaceRegistry } from "../src/factory/store/workspaces.ts";

const [root, url, executable = "bd", interval = "15000"] = process.argv.slice(2);
assert(root && url, "Expected an isolated synthetic workspace and loopback bd serve URL");
const workspaceId = "fixture";
const roots = new Map([[workspaceId, root]]);
const cli = createCliStoreClient({ executable, workspaces: roots });
const mode = process.env.FACTORY_BENCH_TRANSPORT ?? "auto";
assert(["cli", "auto", "http"].includes(mode), "Invalid benchmark transport");
const http = createHttpStoreClient({
  baseUrls: new Map([[workspaceId, url]]),
  identityReader: cli,
  ...(mode === "auto" ? { fallback: cli } : {}),
});
const reader = mode === "cli" ? cli : http;
const repository = createCachedFactoryRepository(createReadOnlyStoreClient(reader));
const registry = WorkspaceRegistry.create({ executable, workspaces: { [workspaceId]: root } });
const snapshots = new FactorySnapshotService({ registry, reader: repository });
const depth = () => cli.stats();
const metrics = new ReadPathMetrics({ readQueueDepth: depth });
const operations = createTicketOperations();
const handlers = new Map<string, (req: FactoryViewerRequest) => Promise<void> | void>();
registerFactoryViewerGateway({
  api: { registerGatewayMethod: (method, handler) => { handlers.set(method, handler); } },
  registry,
  repository,
  snapshots,
  readPathMetrics: metrics,
  readQueueDepth: depth,
  ticketOperations: operations,
  authorizer: { allowedWorkspaces: () => [workspaceId] },
});

const ids = Array.from({ length: 30 }, (_, index) => `fx-card-${index + 1}`);
const bulk = "factory.viewer.delivery.requirements.bulk";
const single = "factory.viewer.delivery.requirements";
const clients = Array.from({ length: 3 }, (_, index) => {
  const client = { connect: { scopes: ["operator.read", `fixture-client-${index}`] } };
  const call = async <T,>(method: string, params: object): Promise<T> => {
    const handler = handlers.get(method);
    assert(handler, method);
    return new Promise((resolve, reject) => {
      Promise.resolve(handler({
        client,
        params: { workspaceId, ...params },
        respond: (ok, payload, error) => ok ? resolve(payload as T) : reject(new Error(JSON.stringify(error))),
      })).catch(reject);
    });
  };
  return {
    action: (issueId: string) => call(single, { issueId }),
    refresh: () => requestDeliveryRequirementsBulk({
      request: <T,>(method: string, params: unknown) => {
        assert.equal(method, "factory.cards.deliveryRequirements.bulk");
        return call<T>(bulk, { issueIds: (params as { ids: string[] }).ids });
      },
    }, ids),
  };
});

const queueSampler = setInterval(() => {
  peakQueued = Math.max(peakQueued, depth().queued);
}, 5);
let peakQueued = 0;
try {
  const start = performance.now();
  for (let tick = 0; tick < 40; tick++) {
    await delay(Math.max(0, start + tick * Number(interval) - performance.now()));
    const view = await snapshots.refresh(workspaceId);
    assert.equal(view.health, "ok", JSON.stringify(view.lastError));
    const results = await Promise.all(clients.map((client) => client.refresh()));
    for (const result of results) assert.equal(result.size, ids.length);
    if (tick % 4 === 0) await clients[0].action(ids[tick / 4]);
  }
  await delay(Math.max(0, start + 40 * Number(interval) - performance.now()));
  const result = metrics.snapshot();
  console.log(JSON.stringify({ elapsedMs: Math.round(performance.now() - start), peakQueued, ...result }, null, 2));
  assert.equal(result.totalFailures, 0);
  assert.equal(result.totalBusy, 0);
  assert(peakQueued < 4 && result.queueDepthHighWater < 4);
  assert.equal(result.methods.find((item) => item.method === bulk)?.calls, 120);
  assert.equal(result.methods.find((item) => item.method === single)?.calls, 10);
  assert(result.methods.every((item) => item.p95Ms < 500));
} finally {
  clearInterval(queueSampler);
  await snapshots.stop();
  await http.close();
  await cli.close();
}
