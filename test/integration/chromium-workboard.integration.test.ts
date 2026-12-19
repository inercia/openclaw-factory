import { promises as fs } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { startChromiumObserver, type ChromiumObserver } from "../../src/factory/test-support/chromium-observer.test-support.ts";
import {
  createSyntheticBeadsFixture,
  defineSyntheticScenario,
  startDeterministicAgentProvider,
} from "../../src/factory/test-support/integration-fixtures.test-support.ts";
import { startOpenClawFactoryBootstrap } from "../../src/factory/test-support/openclaw-bootstrap.test-support.ts";
import {
  assertSchedulerSessionOwnership,
  startSchedulerScenario,
  type SchedulerScenarioRunner,
  type SchedulerScenarioState,
} from "../../src/factory/test-support/scheduler-scenario.test-support.ts";

interface SnapshotIssue {
  readonly id: string;
  readonly status: string;
  readonly title: string;
}

interface ViewerSnapshot {
  readonly health?: string;
  readonly lastError?: { readonly code: string; readonly message: string };
  readonly boards: readonly {
    readonly key: string;
    readonly columns: readonly {
      readonly status: string;
      readonly issues: readonly SnapshotIssue[];
    }[];
  }[];
  readonly unfiled: readonly SnapshotIssue[];
}

describe("Factory in real Chromium", () => {
  it("recovers the persisted Dolt endpoint after executable config reloads", async () => {
    const provider = await startDeterministicAgentProvider({
      steps: [{ text: "No model action is required for Dolt endpoint recovery." }],
    });
    let gateway: Awaited<ReturnType<typeof startOpenClawFactoryBootstrap>> | undefined;
    let observer: ChromiumObserver | undefined;
    let failure: unknown;
    try {
      gateway = await startOpenClawFactoryBootstrap({
        reloadMode: "hybrid",
        modelsConfig: provider.config.models,
        agentsConfig: {
          defaults: provider.config.agents.defaults,
          list: provider.config.agents.list,
        },
      });
      await gateway.call("factory.stores.bootstrap", {});
      await expect.poll(async () => {
        try {
          const configured = await gateway!.call("factory.viewer.workspaces.list", {}) as {
            workspaces: Array<{ id: string; availability: string }>;
          };
          return configured.workspaces[0]?.availability;
        } catch {
          return undefined;
        }
      }, { timeout: 45_000 }).toBe("available");
      const storeRoot = path.join(gateway.stateDir, "plugins", "factory", "stores", "default");
      const stateFiles = {
        pid: path.join(storeRoot, ".beads", "dolt-server.pid"),
        port: path.join(storeRoot, ".beads", "dolt-server.port"),
      };
      await expect.poll(async () => fs.stat(stateFiles.pid).then(() => true, () => false), {
        timeout: 15_000,
      }).toBe(true);
      const persistedPid = Number((await fs.readFile(stateFiles.pid, "utf8")).trim());
      const persistedPort = Number((await fs.readFile(stateFiles.port, "utf8")).trim());
      expect(persistedPid).toBeGreaterThan(1);
      expect(persistedPort).toBeGreaterThan(0);

      const rewriteExecutable = async (executable?: string) => {
        const config = JSON.parse(await fs.readFile(gateway!.configPath, "utf8")) as {
          plugins: { entries: { factory: { config: Record<string, unknown> } } };
        };
        if (executable) config.plugins.entries.factory.config.executable = executable;
        else delete config.plugins.entries.factory.config.executable;
        await fs.writeFile(gateway!.configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
      };

      await rewriteExecutable(path.join(gateway.rootDir, "missing-bd"));
      await expect.poll(async () => {
        try {
          const result = await gateway!.call("factory.viewer.startup.preflight", {
            workspaceId: "default",
            refresh: true,
          }) as { ok: boolean; error?: { code: string } };
          return result.ok ? "ok" : result.error?.code;
        } catch (error) {
          return error instanceof Error && error.message.includes("bd_missing")
            ? "bd_missing"
            : error instanceof Error
              ? error.message
              : String(error);
        }
      }, { timeout: 30_000 }).toBe("bd_missing");
      process.kill(persistedPid, 0);
      expect(Number((await fs.readFile(stateFiles.port, "utf8")).trim())).toBe(persistedPort);

      observer = await startChromiumObserver({
        gateway,
        artifactName: "factory-chromium-dolt-reload-broken",
        waitForCard: false,
      });
      await observer.page.locator(".factory-preflight--failed")
        .getByText("bd is not installed", { exact: false }).waitFor();

      await rewriteExecutable();
      await expect.poll(async () => {
        const result = await gateway!.call("factory.viewer.startup.preflight", {
          workspaceId: "default",
          refresh: true,
        }) as { ok: boolean };
        return result.ok;
      }, { timeout: 30_000 }).toBe(true);
      process.kill(persistedPid, 0);
      expect(Number((await fs.readFile(stateFiles.pid, "utf8")).trim())).toBe(persistedPid);
      expect(Number((await fs.readFile(stateFiles.port, "utf8")).trim())).toBe(persistedPort);

      await observer.page.getByRole("button", { name: "Refresh", exact: true }).click();
      await observer.page.getByText("This store has no boards yet", { exact: true }).waitFor();
      const snapshot = await gateway.call("factory.viewer.snapshot.read", {
        workspaceId: "default",
      }) as ViewerSnapshot;
      expect(snapshot.health).toBe("ok");
      expect(snapshot.boards).toEqual([]);
      observer.assertNoPageErrors();
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await observer?.close({ failure });
      await gateway?.close({ failure });
      await provider.close();
    }
  }, 180_000);

  it("keeps zero-workspace setup guidance visible after first-load convergence", async () => {
    const provider = await startDeterministicAgentProvider({
      steps: [{ text: "No model action is required for zero-workspace verification." }],
    });
    const gateway = await startOpenClawFactoryBootstrap({
      modelsConfig: provider.config.models,
      agentsConfig: {
        defaults: provider.config.agents.defaults,
        list: [{ id: "fixture-agent" }],
      },
    });
    let observer: ChromiumObserver | undefined;
    let failure: unknown;
    try {
      const workspaces = await gateway.call("factory.viewer.workspaces.list", {}) as {
        workspaces: unknown[];
      };
      expect(workspaces.workspaces).toEqual([]);

      observer = await startChromiumObserver({
        gateway,
        artifactName: "factory-chromium-no-workspace",
        waitForCard: false,
      });
      const page = observer.page;
      const setup = page.locator(".factory-preflight--failed");
      await setup.getByText("No Factory workspace is configured", { exact: false }).waitFor();
      await page.waitForLoadState("networkidle");
      expect(await setup.textContent()).toContain(
        "Create the default store to continue.",
      );
      await page.getByRole("button", { name: "Create default store", exact: true }).waitFor();

      for (let attempt = 0; attempt < 2; attempt += 1) {
        await page.getByRole("button", { name: "Refresh", exact: true }).click();
        await page.waitForLoadState("networkidle");
        await setup.waitFor();
        expect(await setup.textContent()).toContain("No Factory workspace is configured");
      }

      const pageErrors = observer.diagnostics.filter((entry) => entry.kind === "pageerror");
      const consoleErrors = observer.diagnostics.filter(
        (entry) => entry.kind === "console" && entry.type === "error",
      );
      const failedResponses = observer.diagnostics.filter((entry) => entry.kind === "response");
      expect(pageErrors).toEqual([]);
      expect(consoleErrors.every((entry) =>
        entry.text === "Failed to load resource: the server responded with a status of 404 (Not Found)"
      )).toBe(true);
      expect(failedResponses.every((entry) =>
        entry.url?.includes("/api/users/gateway-owner/avatar") === true
      )).toBe(true);
      observer.assertNoPageErrors();
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await observer?.close({ failure });
      await gateway.close({ failure });
      await provider.close();
    }
  }, 120_000);

  it("offers and creates the default store on a clean Gateway host", async () => {
    const provider = await startDeterministicAgentProvider({
      steps: [{ text: "No model action is required for first-use Factory setup." }],
    });
    let gateway: Awaited<ReturnType<typeof startOpenClawFactoryBootstrap>> | undefined;
    let observer: ChromiumObserver | undefined;
    let failure: unknown;
    try {
      gateway = await startOpenClawFactoryBootstrap({
        reloadMode: "hybrid",
        modelsConfig: provider.config.models,
        agentsConfig: provider.config.agents,
      });
      const initialCapability = await gateway.call("factory.viewer.workspaces.list", {}) as {
        workspaces: unknown[];
        bootstrap?: { available?: boolean };
      };
      expect(initialCapability.workspaces).toEqual([]);
      expect(initialCapability.bootstrap).toEqual({ available: true });

      observer = await startChromiumObserver({
        gateway,
        artifactName: "factory-chromium-first-use-bootstrap",
        waitForCard: false,
      });
      const create = observer.page.getByRole("button", {
        name: "Create default store",
        exact: true,
      });
      await create.waitFor();
      await create.click();

      let configuredRoot: string | undefined;
      await expect.poll(async () => {
        try {
          const persisted = JSON.parse(await fs.readFile(gateway!.configPath, "utf8")) as {
            plugins?: { entries?: { factory?: { config?: { workspaces?: Record<string, string> } } } };
          };
          configuredRoot = persisted.plugins?.entries?.factory?.config?.workspaces?.default;
          return configuredRoot;
        } catch {
          return undefined;
        }
      }, { timeout: 45_000 }).toBeTypeOf("string");
      expect(configuredRoot).toBe(
        path.join(gateway.stateDir, "plugins", "factory", "stores", "default"),
      );

      let configured: { workspaces: Array<{ id: string; availability: string }> } | undefined;
      await expect.poll(async () => {
        try {
          configured = await gateway!.call("factory.viewer.workspaces.list", {}) as typeof configured;
          return configured?.workspaces[0]?.availability;
        } catch {
          return undefined;
        }
      }, { timeout: 45_000 }).toBe("available");
      expect(configured!.workspaces).toEqual([
        expect.objectContaining({ id: "default", availability: "available" }),
      ]);
      await observer.page.getByText("This store has no boards yet", { exact: true }).waitFor({
        timeout: 45_000,
      });
      await expect.poll(() => observer!.page.getByRole("button", {
        name: "Create default store",
        exact: true,
      }).count()).toBe(0);
      const snapshot = await gateway.call("factory.viewer.snapshot.read", {
        workspaceId: "default",
      }) as { workspaceId: string; health: string; boards: unknown[] };
      expect(snapshot).toMatchObject({ workspaceId: "default", health: "ok", boards: [] });

      observer.assertNoPageErrors();
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await observer?.close({ failure });
      await gateway?.close({ failure });
      await provider.close();
    }
  });

  it("keeps a healthy store usable while another configured store is unavailable", async () => {
    const alpha = await createSyntheticBeadsFixture({
      prefix: "fu",
      scenario: defineSyntheticScenario({
        board: { key: "availability-board", title: "Availability board" },
        tickets: [{ key: "alpha", title: "Alpha remains healthy" }],
      }),
    });
    const alphaContext = JSON.parse(await alpha.runBd(["context", "--json"])) as {
      server_port?: number;
    };
    if (!alphaContext.server_port) throw new Error("Alpha fixture did not expose its Dolt server port");
    let beta: Awaited<ReturnType<typeof createSyntheticBeadsFixture>>;
    try {
      beta = await createSyntheticBeadsFixture({
        prefix: "fv",
        root: `${alpha.root}/factory-integration-beta`,
        sharedHomeRoot: alpha.root,
        manageSharedServer: false,
        externalServer: { port: alphaContext.server_port, database: "fv_availability" },
        scenario: defineSyntheticScenario({
          board: { key: "availability-board", title: "Availability board" },
          tickets: [{ key: "beta", title: "Beta returns after repair" }],
        }),
      });
    } catch (error) {
      await alpha.cleanup();
      throw error;
    }
    let provider: Awaited<ReturnType<typeof startDeterministicAgentProvider>>;
    try {
      provider = await startDeterministicAgentProvider({
        steps: [{ text: "No model action is required for store availability verification." }],
      });
    } catch (error) {
      await beta.cleanup();
      await alpha.cleanup();
      throw error;
    }

    const betaBeads = path.join(beta.storeRoot, ".beads");
    const betaOffline = `${betaBeads}.fixture-unavailable`;
    let betaRenamed = false;
    const takeBetaOffline = async () => {
      if (betaRenamed) return;
      await fs.rename(betaBeads, betaOffline);
      betaRenamed = true;
    };
    const restoreBeta = async () => {
      if (!betaRenamed) return;
      await fs.rename(betaOffline, betaBeads);
      betaRenamed = false;
    };

    let gateway: Awaited<ReturnType<typeof startOpenClawFactoryBootstrap>> | undefined;
    let observer: ChromiumObserver | undefined;
    let failure: unknown;
    try {
      await takeBetaOffline();
      gateway = await startOpenClawFactoryBootstrap({
        rootDir: alpha.root,
        workspaceRoots: { alpha: alpha.storeRoot, beta: beta.storeRoot },
        modelsConfig: provider.config.models,
        agentsConfig: {
          defaults: { ...provider.config.agents.defaults, workspace: alpha.repository.root },
          list: [{ id: "fixture-agent" }],
        },
        factoryConfig: {
          store: { transport: "cli" },
          scheduler: { enabled: false },
          sessions: { worktree: "off", openAfterStart: false },
          writes: { enabled: true, allowDelete: false, workspaces: ["alpha", "beta"] },
        },
      });

      const workspaces = await gateway.call("factory.viewer.workspaces.list", {}) as {
        workspaces: { id: string; availability?: string; availabilityError?: { code: string } }[];
      };
      expect(workspaces.workspaces).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "alpha", availability: "available" }),
        expect.objectContaining({
          id: "beta",
          availability: "unavailable",
          availabilityError: expect.objectContaining({ code: expect.any(String) }),
        }),
      ]));

      observer = await startChromiumObserver({
        gateway,
        artifactName: "factory-chromium-partial-store-availability",
        factoryPath: "/plugin?plugin=factory&id=factory&p.workspaceId=alpha",
      });
      const page = observer.page;
      await page.getByText("Alpha remains healthy", { exact: true }).waitFor();

      const selectStore = async (workspaceId: string) => {
        await page.locator(
          'button.picker-select__trigger[aria-haspopup="listbox"][aria-label^="Store"]',
        ).click();
        await page.locator(`.picker-select__option[data-value="${workspaceId}"]`).click();
      };

      await page.getByRole("button", { name: "New ticket in Open", exact: true }).first().click();
      await page.getByPlaceholder("Ticket title").fill("Created while Beta is unavailable");
      await page.getByRole("button", { name: "Create", exact: true }).click();
      await page.getByText("Created while Beta is unavailable", { exact: true }).waitFor();
      expect((await alpha.list()).some((row) => row.title === "Created while Beta is unavailable")).toBe(true);

      await selectStore("beta");
      await expect.poll(async () =>
        page.getByText("Alpha remains healthy", { exact: true }).count(),
      ).toBe(0);
      const initialBetaError = await readSnapshotForWorkspace(gateway, "beta");
      expect(initialBetaError).toMatchObject({ health: "error", boards: [], unfiled: [] });
      expect(initialBetaError.lastError).toBeDefined();

      await restoreBeta();
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await page.getByText("Beta returns after repair", { exact: true }).waitFor();
      expect((await readSnapshotForWorkspace(gateway, "beta")).health).toBe("ok");

      await takeBetaOffline();
      const staleBeta = await readSnapshotForWorkspace(gateway, "beta");
      expect(staleBeta).toMatchObject({ health: "stale", lastError: expect.any(Object) });
      expect(snapshotIssues(staleBeta).map((issue) => issue.title)).toContain("Beta returns after repair");
      expect(snapshotIssues(staleBeta).map((issue) => issue.title)).not.toContain("Alpha remains healthy");
      await selectStore("alpha");
      await page.getByText("Created while Beta is unavailable", { exact: true }).waitFor();
      expect(await page.getByText("Beta returns after repair", { exact: true }).count()).toBe(0);

      await restoreBeta();
      await selectStore("beta");
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await page.getByText("Beta returns after repair", { exact: true }).waitFor();
      expect((await readSnapshotForWorkspace(gateway, "beta")).health).toBe("ok");
      const betaRows = await beta.list();
      expect(betaRows.some((row) => row.title === "Created while Beta is unavailable")).toBe(false);
      expect(betaRows.some((row) => row.title === "Beta returns after repair")).toBe(true);
      observer.assertNoPageErrors();
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await restoreBeta();
      await observer?.close({ failure });
      await gateway?.close({ failure });
      await provider.close();
      await beta.cleanup();
      await alpha.cleanup();
    }
  }, 240_000);

  it("keeps colliding store identities isolated while switching", async () => {
    const scenario = defineSyntheticScenario({
      board: { key: "collision-board", title: "Collision board" },
      tickets: [{ key: "collision", title: "Placeholder title", description: "Placeholder description" }],
    });
    const alpha = await createSyntheticBeadsFixture({
      prefix: "fx",
      scenario: {
        ...scenario,
        tickets: [{
          ...scenario.tickets[0]!,
          title: "Alpha collision ticket",
          description: "alpha-only description",
        }],
      },
    });
    const alphaContext = JSON.parse(await alpha.runBd(["context", "--json"])) as {
      server_port?: number;
    };
    if (!alphaContext.server_port) throw new Error("Alpha fixture did not expose its Dolt server port");
    let beta: Awaited<ReturnType<typeof createSyntheticBeadsFixture>>;
    try {
      beta = await createSyntheticBeadsFixture({
        prefix: "fx",
        root: `${alpha.root}/factory-integration-beta`,
        sharedHomeRoot: alpha.root,
        manageSharedServer: false,
        externalServer: { port: alphaContext.server_port, database: "fx_beta_collision" },
        scenario: {
          ...scenario,
          tickets: [{
            ...scenario.tickets[0]!,
            title: "Beta collision ticket",
            description: "beta-only description",
            status: "blocked",
          }],
        },
      });
    } catch (error) {
      await alpha.cleanup();
      throw error;
    }
    const ticketId = alpha.ticketIds.collision!;
    expect(beta.ticketIds.collision).toBe(ticketId);
    expect(beta.boardId).toBe(alpha.boardId);
    await alpha.runBd(["config", "set", "custom.openclaw.store.name", "Alpha fixture"]);
    await beta.runBd(["config", "set", "custom.openclaw.store.name", "Beta fixture"]);
    await alpha.runBd(["comment", ticketId, "alpha-only comment", "--json"]);
    await beta.runBd(["comment", ticketId, "beta-only comment", "--json"]);
    const provider = await startDeterministicAgentProvider({
      steps: [{ text: "The collision fixture requires no agent action." }],
    });
    let gateway: Awaited<ReturnType<typeof startOpenClawFactoryBootstrap>> | undefined;
    let observer: ChromiumObserver | undefined;
    let failure: unknown;
    try {
      gateway = await startOpenClawFactoryBootstrap({
        rootDir: alpha.root,
        workspaceRoots: { alpha: alpha.storeRoot, beta: beta.storeRoot },
        modelsConfig: provider.config.models,
        agentsConfig: {
          defaults: { ...provider.config.agents.defaults, workspace: alpha.repository.root },
          list: [{ id: "fixture-agent" }],
        },
        factoryConfig: {
          writes: { enabled: true, allowDelete: false, workspaces: ["alpha", "beta"] },
        },
      });
      observer = await startChromiumObserver({
        gateway,
        artifactName: "factory-chromium-store-collisions",
        factoryPath: "/plugin?plugin=factory&id=factory&p.workspaceId=alpha",
      });
      const page = observer.page;
      const openDetail = async (title: string, description: string, comment: string) => {
        await page.getByText(title, { exact: true }).first().click();
        await page.locator(".factory-detail").waitFor();
        await page.getByText(description, { exact: true }).waitFor();
        await page.getByRole("tab", { name: "Comments", exact: true }).click();
        await page.getByText(comment, { exact: true }).waitFor();
        await page.locator(".factory-detail__close").click();
        await page.locator(".factory-detail").waitFor({ state: "detached" });
      };
      const switchStore = async (store: string) => {
        await page.locator(".factory-store-switcher button").click();
        await page.locator(".picker-select__option").filter({ hasText: store }).click();
      };

      await page.locator(`[data-card-id="${ticketId}"]`).waitFor();
      await openDetail("Alpha collision ticket", "alpha-only description", "alpha-only comment");
      await switchStore("Beta fixture");
      await page.getByText("Beta collision ticket", { exact: true }).waitFor();
      expect(await page.getByText("Alpha collision ticket", { exact: true }).count()).toBe(0);
      await openDetail("Beta collision ticket", "beta-only description", "beta-only comment");
      await switchStore("Alpha fixture");
      await page.getByText("Alpha collision ticket", { exact: true }).waitFor();
      await openDetail("Alpha collision ticket", "alpha-only description", "alpha-only comment");
      observer.assertNoPageErrors();
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await observer?.close({ failure });
      await gateway?.close({ failure });
      await provider.close();
      await beta.cleanup();
      await alpha.cleanup();
    }
  }, 180_000);

  it("creates tickets only in each explicitly selected store", async () => {
    const alpha = await createSyntheticBeadsFixture({
      prefix: "fa",
      scenario: defineSyntheticScenario({
        board: { key: "shared-board", title: "Alpha board" },
        tickets: [{ key: "existing", title: "Alpha existing" }],
      }),
    });
    const alphaContext = JSON.parse(await alpha.runBd(["context", "--json"])) as {
      server_port?: number;
    };
    if (!alphaContext.server_port) throw new Error("Alpha fixture did not expose its Dolt server port");
    let beta: Awaited<ReturnType<typeof createSyntheticBeadsFixture>>;
    try {
      beta = await createSyntheticBeadsFixture({
        prefix: "fb",
        root: `${alpha.root}/factory-integration-beta`,
        sharedHomeRoot: alpha.root,
        manageSharedServer: false,
        externalServer: { port: alphaContext.server_port, database: "fb_selected_store" },
        scenario: defineSyntheticScenario({
          board: { key: "shared-board", title: "Beta board" },
          tickets: [{ key: "existing", title: "Beta existing" }],
        }),
      });
    } catch (error) {
      await alpha.cleanup();
      throw error;
    }
    let provider: Awaited<ReturnType<typeof startDeterministicAgentProvider>>;
    try {
      provider = await startDeterministicAgentProvider({
        steps: [{ text: "No model action is required for Control UI creation." }],
      });
    } catch (error) {
      await beta.cleanup();
      await alpha.cleanup();
      throw error;
    }
    let gateway: Awaited<ReturnType<typeof startOpenClawFactoryBootstrap>> | undefined;
    let observer: ChromiumObserver | undefined;
    let failure: unknown;
    try {
      gateway = await startOpenClawFactoryBootstrap({
        rootDir: alpha.root,
        workspaceRoots: { alpha: alpha.storeRoot, beta: beta.storeRoot },
        modelsConfig: provider.config.models,
        agentsConfig: {
          defaults: { ...provider.config.agents.defaults, workspace: alpha.repository.root },
          list: [{ id: "fixture-agent" }],
        },
        factoryConfig: {
          scheduler: { enabled: false },
          sessions: { worktree: "off", openAfterStart: false },
          writes: { enabled: true, allowDelete: false, workspaces: ["alpha", "beta"] },
        },
      });
      observer = await startChromiumObserver({
        gateway,
        artifactName: "factory-chromium-create-store-isolation",
        waitForCard: false,
      });
      const page = observer.page;

      const openStore = async (workspaceId: string, existingTitle: string) => {
        const trigger = page.locator(
          'button.picker-select__trigger[aria-haspopup="listbox"][aria-label^="Store"]',
        );
        await trigger.click();
        await page.locator(`.picker-select__option[data-value="${workspaceId}"]`).click();
        await page.getByText(existingTitle, { exact: true }).waitFor();
      };
      const createIn = async (workspaceId: string, title: string) => {
        await page.getByRole("button", { name: "New ticket in Open", exact: true }).first().click();
        const destination = page.locator(".factory-draft__destination-store");
        await destination.waitFor();
        await expect(destination.inputValue()).resolves.toBe(workspaceId);
        await page.getByPlaceholder("Ticket title").fill(title);
        await page.getByRole("button", { name: "Create", exact: true }).click();
        await page.getByText(title, { exact: true }).waitFor();
      };

      await openStore("alpha", "Alpha existing");
      await createIn("alpha", "Created only in Alpha");
      await expect.poll(async () =>
        (await alpha.list()).some((row) => row.title === "Created only in Alpha"),
      ).toBe(true);
      expect((await beta.list()).some((row) => row.title === "Created only in Alpha")).toBe(false);

      await openStore("beta", "Beta existing");
      await createIn("beta", "Created only in Beta");
      await expect.poll(async () =>
        (await beta.list()).some((row) => row.title === "Created only in Beta"),
      ).toBe(true);
      expect((await alpha.list()).some((row) => row.title === "Created only in Beta")).toBe(false);

      const alphaBoard = await readSnapshotForWorkspace(gateway, "alpha");
      const betaBoard = await readSnapshotForWorkspace(gateway, "beta");
      expect(alphaBoard.boards.find((board) => board.key === "shared-board")).toBeDefined();
      expect(betaBoard.boards.find((board) => board.key === "shared-board")).toBeDefined();
      expect(snapshotIssues(alphaBoard).some((issue) => issue.title === "Created only in Beta")).toBe(false);
      expect(snapshotIssues(betaBoard).some((issue) => issue.title === "Created only in Alpha")).toBe(false);
      observer.assertNoPageErrors();
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await observer?.close({ failure });
      await gateway?.close();
      await provider.close();
      await beta.cleanup();
      await alpha.cleanup();
    }
  }, 180_000);

  it("keeps a large graph lazy, keyboard-usable and disposable", async () => {
    const tasks = Array.from({ length: 40 }, (_, index) => ({
      key: `graph-${index}`,
      title: index === 23 ? "Graph keyboard needle" : `Graph task ${index}`,
      ...(index > 0 ? { dependsOn: [`graph-${index - 1}`] } : {}),
    }));
    const fixture = await createSyntheticBeadsFixture({
      prefix: "fg",
      scenario: defineSyntheticScenario({
        board: { key: "graph-board", title: "Graph browser board" },
        tickets: tasks,
      }),
    });
    let provider: Awaited<ReturnType<typeof startDeterministicAgentProvider>>;
    try {
      provider = await startDeterministicAgentProvider({
        steps: [{ text: "The graph fixture requires no model action." }],
      });
    } catch (error) {
      await fixture.cleanup();
      throw error;
    }
    let gateway: Awaited<ReturnType<typeof startOpenClawFactoryBootstrap>> | undefined;
    let observer: ChromiumObserver | undefined;
    let failure: unknown;
    try {
      gateway = await startOpenClawFactoryBootstrap({
        rootDir: fixture.root,
        workspaceRoots: { fixture: fixture.storeRoot },
        modelsConfig: provider.config.models,
        agentsConfig: {
          defaults: { ...provider.config.agents.defaults, workspace: fixture.repository.root },
          list: [{ id: "fixture-agent" }],
        },
        factoryConfig: {
          scheduler: { enabled: false },
          sessions: { worktree: "off", openAfterStart: false },
          writes: { enabled: false, allowDelete: false, workspaces: [] },
        },
      });
      observer = await startChromiumObserver({
        gateway,
        artifactName: "factory-chromium-graph",
      });
      const page = observer.page;
      const scriptsBeforeGraph = await page.evaluate(() =>
        performance.getEntriesByType("resource")
          .map((entry) => entry.name)
          .filter((name) => /\.js(?:$|\?)/.test(name)),
      );

      const startedAt = Date.now();
      const selectView = async (name: "Graph" | "Kanban") => {
        await page.getByRole("button", { name: "View", exact: true }).click();
        await page.getByRole("menuitemradio", { name, exact: true }).click();
      };
      await selectView("Graph");
      await page.getByRole("region", { name: "Ticket relationship graph", exact: true }).waitFor();
      await page.locator(".factory-graph canvas").first().waitFor();
      expect(Date.now() - startedAt).toBeLessThan(10_000);

      const links = page.locator(".factory-graph__ticket-link");
      expect(await links.count()).toBe(40);
      const canvasCount = await page.locator(".factory-graph canvas").count();
      expect(canvasCount).toBeGreaterThan(0);
      const hasPaintedPixels = () => page.locator(".factory-graph canvas").evaluateAll((canvases) =>
        canvases.some((element) => {
          const canvas = element as HTMLCanvasElement;
          const context = canvas.getContext("2d");
          if (!context || canvas.width === 0 || canvas.height === 0) return false;
          const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
          for (let index = 3; index < pixels.length; index += 4) {
            if (pixels[index] !== 0) return true;
          }
          return false;
        }),
      );
      await expect.poll(hasPaintedPixels).toBe(true);
      const scriptsWithGraph = await page.evaluate(() =>
        performance.getEntriesByType("resource")
          .map((entry) => entry.name)
          .filter((name) => /\.js(?:$|\?)/.test(name)),
      );
      expect(scriptsWithGraph.some((entry) => !scriptsBeforeGraph.includes(entry))).toBe(true);

      const lastTicketText = await links.last().textContent();
      await links.first().focus();
      await links.first().press("End");
      await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe(lastTicketText);
      await page.keyboard.press("Enter");
      await page.locator(".factory-detail").waitFor();
      await page.locator(".factory-detail__close").click();
      await page.locator(".factory-detail").waitFor({ state: "detached" });
      await expect.poll(() => page.evaluate(() =>
        Boolean(document.activeElement?.classList.contains("factory-graph__ticket-link")) ||
        Boolean(document.activeElement?.classList.contains("factory-graph-toggle")),
      )).toBe(true);

      await page.getByRole("button", { name: "Horizontal layout", exact: true }).click();
      await page.getByRole("button", { name: "Fit graph to view", exact: true }).click();
      for (let cycle = 0; cycle < 3; cycle += 1) {
        await selectView("Kanban");
        expect(await page.locator(".factory-graph canvas").count()).toBe(0);
        await selectView("Graph");
        await page.locator(".factory-graph canvas").first().waitFor();
        expect(await page.locator(".factory-graph canvas").count()).toBe(canvasCount);
      }

      const finalScripts = await page.evaluate(() =>
        performance.getEntriesByType("resource")
          .map((entry) => entry.name)
          .filter((name) => /\.js(?:$|\?)/.test(name)),
      );
      expect(new Set(finalScripts).size).toBe(finalScripts.length);
      observer.assertNoPageErrors();
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await observer?.close({ failure });
      await gateway?.close({ failure });
      await provider.close();
      await fixture.cleanup();
    }
  }, 240_000);

  it("converges the real UI, Gateway, bd, scheduler and sessions", async () => {
    const scenario = defineSyntheticScenario({
      board: { key: "chromium-board", title: "Chromium board" },
      schedulerAlternatives: [["first", "second"]],
      tickets: [
        {
          key: "first",
          title: "Chromium first candidate",
          priority: 1,
          createdAt: "2026-01-01T00:00:00Z",
          assignee: "fixture-agent",
        },
        {
          key: "second",
          title: "Chromium second candidate",
          priority: 1,
          createdAt: "2026-01-01T00:00:00Z",
          assignee: "fixture-agent",
        },
      ],
    });
    let runner: SchedulerScenarioRunner | undefined;
    let observer: ChromiumObserver | undefined;
    let failure: unknown;
    try {
      runner = await startSchedulerScenario({ scenario, capacity: 1, timeoutMs: 45_000 });
      observer = await startChromiumObserver({
        gateway: runner.gateway,
        artifactName: "factory-chromium-convergence",
      });
      const page = observer.page;

      const catalog = await runner.gateway.call("plugins.controlUi.list", {}) as {
        plugins: Array<{ pluginId: string; revision: string; entryUrl: string }>;
      };
      const factory = catalog.plugins.find((entry) => entry.pluginId === "factory");
      expect(factory).toBeDefined();
      expect(factory!.revision).toMatch(/^[a-f0-9]{64}$/);
      expect(factory!.entryUrl).toContain(`/factory/${factory!.revision}/`);
      expect(runner.gateway.logs()).toContain(
        `factory: plugin artifact revision is current (${runner.gateway.artifact.revision})`,
      );
      const loadedResources = await page.evaluate(() =>
        performance.getEntriesByType("resource").map((entry) => entry.name));
      expect(loadedResources).toContain(new URL(factory!.entryUrl, runner.gateway.baseUrl).href);
      expect(page.url()).not.toContain("token=");

      const initialSnapshot = await readSnapshot(runner, true);
      const initialGatewayIssues = snapshotIssues(initialSnapshot);
      const initialBdIssues = (await runner.fixture.list()).filter((row) => row.id !== runner.fixture.boardId);
      expect(initialGatewayIssues.map((issue) => issue.id).sort()).toEqual(
        initialBdIssues.map((issue) => issue.id).sort(),
      );
      expect(await page.locator("[data-card-id]").evaluateAll((elements) =>
        elements.map((element) => element.getAttribute("data-card-id")))).toEqual(
        initialGatewayIssues.map((issue) => issue.id),
      );
      for (const issue of initialGatewayIssues) {
        await page.getByText(issue.title, { exact: true }).first().waitFor();
      }
      await page.getByRole("region", { name: "Open, 2" }).waitFor();

      await page.getByRole("button", { name: "New ticket in Open", exact: true }).first().click();
      await page.getByPlaceholder("Ticket title").fill("Created through Chromium");
      await page.getByRole("button", { name: "Create", exact: true }).click();
      await page.getByText("Created through Chromium", { exact: true }).waitFor();

      const uiCreated = await runner.waitFor("the UI write to reach bd", async () => {
        const row = (await runner.fixture.list()).find((entry) => entry.title === "Created through Chromium");
        return row;
      });
      expect(uiCreated.status).toBe("open");
      const afterWriteSnapshot = await readSnapshot(runner, true);
      expect(snapshotIssues(afterWriteSnapshot).find((issue) => issue.id === uiCreated.id)).toMatchObject({
        title: "Created through Chromium",
        status: "open",
      });
      await page.locator(`[data-card-id="${uiCreated.id}"]`).waitFor();

      await runner.triggerPass();
      let lastObserved: SchedulerScenarioState | undefined;
      const convergedState = await runner.waitFor("one authoritative scheduler winner", async () => {
        const state = await runner.state();
        lastObserved = state;
        const selected = await runner.selectedTicket(state);
        const session = state.sessionRows.find((row) => row.status === "done");
        if (selected && session && runner.provider.requests.length >= 2) return { selected, state };
        return undefined;
      }).catch((error) => {
        throw new Error(
          `${error instanceof Error ? error.message : String(error)} ` +
          `Last state: ${JSON.stringify(lastObserved)} Provider requests: ${runner!.provider.requests.length}`,
        );
      });
      const selected = convergedState.selected;
      expect(scenario.schedulerAlternatives?.[0]).toContain(selected);
      expect(convergedState.state.scheduler.failures).toBe(0);
      expect(convergedState.state.scheduler.tracked).toBe(1);
      expect(convergedState.state.scheduler.availableSlots).toBe(0);
      await assertSchedulerSessionOwnership({
        runner,
        selected,
        state: convergedState.state,
      });

      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      const selectedId = runner.fixture.ticketIds[selected]!;
      await page.locator(`.factory-column--in_progress [data-card-id="${selectedId}"]`).waitFor();
      const selectedCard = page.locator(`[data-card-id="${selectedId}"]`);
      const selectedCardText = await selectedCard.innerText();
      const selectedSession = convergedState.state.sessionRows.find((row) =>
        row.label === `${selectedId} · ${convergedState.state.tickets[selected]?.title}`);
      expect(selectedSession).toBeDefined();
      expect(selectedCardText).toContain(selectedSession!.label as string);
      expect(selectedCardText).toContain("Done");

      const schedulerButton = page.getByRole("button", { name: /^Pause scheduling\./ });
      await schedulerButton.waitFor();
      expect(await schedulerButton.getAttribute("class")).toContain("factory-scheduler--playing");
      await page.getByRole("region", { name: "In progress, 1" }).waitFor();
      await page.getByRole("region", { name: "Open, 2" }).waitFor();

      const finalSnapshot = await readSnapshot(runner, true);
      const finalBdIssues = (await runner.fixture.list()).filter((row) => row.id !== runner.fixture.boardId);
      const finalGatewayById = new Map(snapshotIssues(finalSnapshot).map((issue) => [issue.id, issue]));
      expect([...finalGatewayById.keys()].sort()).toEqual(finalBdIssues.map((issue) => issue.id).sort());
      for (const row of finalBdIssues) {
        expect(finalGatewayById.get(row.id)?.status).toBe(row.status);
      }
      expect(finalGatewayById.get(selectedId)?.status).toBe("in_progress");
      expect(await page.locator(".factory-column--open [data-card-id]").count()).toBe(2);
      expect(await page.locator(".factory-column--in_progress [data-card-id]").count()).toBe(1);
      observer.assertNoPageErrors();
      expect(observer.diagnostics.filter((entry) =>
        entry.kind === "response" && entry.url?.includes(`/factory/${factory!.revision}/`))).toEqual([]);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await observer?.close({ failure });
      await runner?.close({ failure });
    }
  }, 180_000);
});

async function readSnapshot(runner: SchedulerScenarioRunner, refresh = false): Promise<ViewerSnapshot> {
  if (refresh) {
    await runner.gateway.call("factory.viewer.snapshot.refresh", { workspaceId: runner.workspaceId });
  }
  return await runner.gateway.call("factory.viewer.snapshot.read", {
    workspaceId: runner.workspaceId,
  }) as ViewerSnapshot;
}

async function readSnapshotForWorkspace(
  gateway: Awaited<ReturnType<typeof startOpenClawFactoryBootstrap>>,
  workspaceId: string,
): Promise<ViewerSnapshot> {
  await gateway.call("factory.viewer.snapshot.refresh", { workspaceId });
  return await gateway.call("factory.viewer.snapshot.read", { workspaceId }) as ViewerSnapshot;
}

function snapshotIssues(snapshot: ViewerSnapshot): SnapshotIssue[] {
  return [
    ...snapshot.boards.flatMap((board) => board.columns.flatMap((column) => column.issues)),
    ...snapshot.unfiled,
  ];
}
