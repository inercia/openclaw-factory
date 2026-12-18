import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { deliveryEvidenceRevision } from "../../src/factory/delivery/delivery-transitions.ts";
import { readDeliveryEvidenceMetadata } from "../../src/factory/delivery/delivery-evidence.ts";
import { defineSyntheticScenario } from "../../src/factory/test-support/integration-fixtures.test-support.ts";
import {
  buildNativeAutomationJob,
  provisionDisposableGitHubRepository,
  readLiveGitHubHarnessConfig,
  readRuntimeMemory,
  toolReceipt,
  type DisposableGitHubRepository,
  type NativeAutomationJobSpec,
} from "../../src/factory/test-support/live-github-harness.test-support.ts";
import {
  retainIntegrationEvidence,
  retainIntegrationFailure,
} from "../../src/factory/test-support/integration-artifacts.test-support.ts";
import {
  startSchedulerScenario,
  type SchedulerScenarioRunner,
} from "../../src/factory/test-support/scheduler-scenario.test-support.ts";

const config = readLiveGitHubHarnessConfig();
const AGENT_ID = "fixture-agent";
const TICKET_KEY = "live";

describe.skipIf(config === undefined)("disposable live GitHub native PR automations", () => {
  it("verifies ownership, handover, merge/archive gates and restart recovery", async () => {
    const liveConfig = config!;
    const scenario = defineSyntheticScenario({
      board: { key: "live-github-board", title: "Live GitHub board" },
      tickets: [{
        key: TICKET_KEY,
        title: "Exercise disposable native PR automations",
        priority: 1,
        assignee: AGENT_ID,
      }],
    });
    let workspacePath = "";
    let branch = "";
    let ticketId = "";
    let pullRequestUrl = "";
    let currentHead = "";
    let sessionKey = "";
    let sessionId = "";
    let reviewerSessionKey = "";
    let runner: SchedulerScenarioRunner | undefined;
    let repository: DisposableGitHubRepository | undefined;
    let failure: unknown;
    const evidence: Record<string, unknown> = {};

    const providerSteps = [
      {
        action: {
          name: "exec",
          command: `bd --actor 'openclaw-primary:${AGENT_ID}:fixture' update {{ticketId}} --if-assignee ${AGENT_ID} --if-status open --status in_progress --json`,
        },
      },
      { text: "The retained primary session is ready for the live GitHub fixture." },
      {
        action: {
          name: "github_publish",
          arguments: () => ({
            action: "publish",
            workspacePath,
            title: "Disposable native automation fixture",
            body: "Disposable Factory/OpenClaw integration fixture. No production data.",
            draft: false,
          }),
        },
      },
      { text: "The initial disposable pull request publication was requested." },
      {
        action: {
          name: "exec",
          arguments: () => ({
            command: [
              `cd ${shellQuote(workspacePath)}`,
              "printf 'ready\\n' > status.txt",
              "git add status.txt",
              "git commit -m 'Repair disposable fixture'",
              `git push origin HEAD:${shellQuote(branch)}`,
              `head_sha=$(git rev-parse HEAD)`,
              `bd --actor 'openclaw-primary:${AGENT_ID}:${sessionKey}' comment ${ticketId} "PROGRESS: CHECK: $head_sha: OK: disposable native Auto-fix repair verified; live fixture only"`,
            ].join(" && "),
            yieldMs: 10_000,
            maxOutputTokens: 2_000,
          }),
        },
      },
      {
        action: {
          name: "github_publish",
          arguments: () => ({
            action: "publish",
            workspacePath,
            title: "Disposable native automation fixture",
            body: "Updated by the native Auto-fix live harness.",
            draft: false,
          }),
        },
      },
      { text: "The native Auto-fix repair was published and its current-head CHECK recorded." },
      {
        action: {
          name: "github_publish",
          arguments: () => ({
            action: "merge",
            pullRequestUrl,
            expectedHeadCommit: currentHead,
            mergeMethod: "merge",
          }),
        },
      },
      { text: "The manual-policy merge result was observed; no retry loop was started." },
      {
        action: {
          name: "github_publish",
          arguments: () => ({
            action: "merge",
            pullRequestUrl,
            expectedHeadCommit: currentHead,
            mergeMethod: "merge",
          }),
        },
      },
      { text: "The missing-review merge result was observed and deferred." },
      {
        action: {
          name: "exec",
          arguments: () => ({
            command: `bd --actor 'openclaw-reviewer:${AGENT_ID}:${reviewerSessionKey}' comment ${ticketId} "PROGRESS: REVIEW: ${currentHead}: OK: live disposable PR review accepted for the exact head"`,
            yieldMs: 10_000,
            maxOutputTokens: 2_000,
          }),
        },
      },
      { text: "The dedicated reviewer accepted the exact current head." },
      {
        action: {
          name: "github_publish",
          arguments: () => ({
            action: "merge",
            pullRequestUrl,
            expectedHeadCommit: currentHead,
            mergeMethod: "merge",
          }),
        },
      },
      { text: "The exact reviewed head was submitted for native merge." },
      {
        action: {
          name: "sessions",
          arguments: () => ({
            action: "patch",
            key: sessionKey,
            expectedSessionId: sessionId,
            archived: true,
          }),
        },
      },
      { text: "Archival before verified ticket closure was deferred." },
      {
        action: {
          name: "sessions",
          arguments: () => ({
            action: "patch",
            key: sessionKey,
            expectedSessionId: sessionId,
            archived: true,
          }),
        },
      },
      { text: "Archival after verified closure was requested." },
    ];

    try {
      runner = await startSchedulerScenario({
        scenario,
        capacity: 1,
        agentId: AGENT_ID,
        timeoutMs: 120_000,
        providerSteps,
        gatewayEnvironment: {
          GH_TOKEN: liveConfig.token,
          GITHUB_TOKEN: liveConfig.token,
        },
      });
      const fixture = runner.fixture;
      ticketId = fixture.ticketIds[TICKET_KEY]!;
      await configureDeliveryPolicy(fixture.runBd);
      repository = await provisionDisposableGitHubRepository({ fixture, config: liveConfig });
      evidence.repositoryUrl = repository.url;
      await repository.runGh(["auth", "setup-git"], fixture.root);

      await runner.triggerPass();
      const launched = await runner.waitFor("the retained live primary session", async () => {
        const state = await runner!.state();
        return state.tickets[TICKET_KEY]?.status === "in_progress" && state.sessionRows.length === 1
          ? state
          : undefined;
      });
      const session = launched.sessionRows[0]!;
      sessionKey = sessionString(session, "key", "sessionKey");
      sessionId = sessionString(session, "sessionId", "id");
      workspacePath = sessionString(session, "workspaceDir", "spawnedCwd");
      branch = sessionString(
        session.worktree as Record<string, unknown>,
        "branch",
      );
      expect(workspacePath.startsWith(`${fixture.root}/`)).toBe(true);

      await repository.runGit(["config", "user.name", "Factory Live Harness"], workspacePath);
      await repository.runGit(["config", "user.email", "factory-live@example.invalid"], workspacePath);
      await repository.runGit(["remote", "set-url", "origin", `${repository.url}.git`], workspacePath);
      await repository.runGh(["api", `repos/${repository.fullName}`, "--silent"], fixture.root);
      await repository.runGit(["checkout", "-B", branch], workspacePath);
      currentHead = (await repository.runGit(["rev-parse", "HEAD"], workspacePath)).trim();

      const beforePublishRequests = actionRequestCount(runner);
      await runner.gateway.call("chat.send", {
        sessionKey,
        agentId: AGENT_ID,
        idempotencyKey: randomUUID(),
        message: "Publish this disposable live harness branch as its exact PR fixture.",
      });
      await waitForActionRequests(runner, beforePublishRequests + 2);
      await runner.waitFor("the primary publication turn to settle", async () => {
        const state = await runner!.state();
        return state.sessionRows.every((row) => row.hasActiveRun !== true) ? state : undefined;
      });
      evidence.initialPublicationHistory = await runner.gateway.call("chat.history", {
        sessionKey,
        agentId: AGENT_ID,
        limit: 30,
      });
      const pullRequests = await waitForPullRequest(repository, branch, 30_000);
      pullRequestUrl = pullRequests.url;
      const initialReceipt = toolReceipt(runner.provider.requests, "github_publish");
      const initialRequestId = typeof initialReceipt?.requestId === "string"
        ? initialReceipt.requestId
        : `live-initial-${randomUUID()}`;
      await runner.triggerPass();
      await runner.waitFor("Factory custody evidence for the retained primary", async () => {
        const row = await runner!.fixture.show(TICKET_KEY);
        return readDeliveryEvidenceMetadata(row.metadata).status === "valid" ? row : undefined;
      });
      await bindPublication(runner, { ticketId, sessionKey, workspacePath, branch, currentHead, pullRequestUrl, requestId: initialRequestId });
      await fixture.runBdAs(
        `openclaw-primary:${AGENT_ID}:${sessionKey}`,
        ["update", ticketId, "--if-assignee", AGENT_ID, "--if-status", "in_progress", "--status", "ready_to_integrate"],
      );
      await runner.triggerPass();
      await runner.waitFor("the no-automation publication observation", async () => {
        const status = await deliveryStatus(runner!, ticketId);
        return status.nativeAutomations?.autoFix?.state === "absent" ? status : undefined;
      });

      const noAutomation = await deliveryStatus(runner, ticketId);
      expect(noAutomation.nativeAutomations).toMatchObject({
        autoFix: { state: "absent" },
        autoMerge: { state: "absent" },
        autoArchive: { state: "absent" },
      });
      expect((noAutomation.reconcilerDecision as Record<string, unknown> | undefined)?.code)
        .not.toBe("delegated_to_native_auto_fix");
      evidence.noAutomation = noAutomation.nativeAutomations;
      await runner.gateway.call("factory.scheduler.pause", { workspaceId: runner.workspaceId });

      const { writeFile } = await import("node:fs/promises");
      await writeFile(path.join(workspacePath, "status.txt"), "broken\n", "utf8");
      await repository.runGit(["add", "status.txt"], workspacePath);
      await repository.runGit(["commit", "-m", "Create failing disposable fixture"], workspacePath);
      currentHead = (await repository.runGit(["rev-parse", "HEAD"], workspacePath)).trim();
      await repository.runGit(["push", "-u", "origin", branch], workspacePath);
      await waitForCheckState(repository, pullRequestUrl, "FAILURE");
      const autoFixJob = await addAutomation(runner, automationTarget(repository, sessionKey, sessionId), "autoFix");
      expect(autoFixJob.enabled).toBe(true);
      await runner.triggerPass();
      await runner.waitFor("the enabled native Auto-fix observation", async () => {
        const status = await deliveryStatus(runner!, ticketId);
        return status.nativeAutomations?.autoFix?.state === "enabled" ? status : undefined;
      });
      await runAutomation(runner, autoFixJob.id);
      const failingHead = currentHead;
      await runner.waitFor("the repaired GitHub pull request head", async () => {
        const view = await readPullRequest(repository, pullRequestUrl);
        return view.headRefOid !== failingHead ? view : undefined;
      });
      currentHead = (await readPullRequest(repository, pullRequestUrl)).headRefOid;
      await waitForCheckState(repository, pullRequestUrl, "SUCCESS");
      await fixture.runBdAs(
        `openclaw-primary:${AGENT_ID}:${sessionKey}`,
        ["comment", ticketId, `PROGRESS: CHECK: ${currentHead}: OK: native Auto-fix disposable PR repair verified with successful GitHub checks`],
      );
      const fixReceipt = toolReceipt(runner.provider.requests, "github_publish");
      const fixRequestId = typeof fixReceipt?.requestId === "string"
        ? fixReceipt.requestId
        : `live-fix-${randomUUID()}`;
      await bindPublication(runner, { ticketId, sessionKey, workspacePath, branch, currentHead, pullRequestUrl, requestId: fixRequestId });
      evidence.autoFix = { jobId: autoFixJob.id, head: currentHead, checks: "SUCCESS" };

      await updateAutomation(runner, autoFixJob, false);
      await runner.triggerPass();
      await runner.gateway.call("factory.scheduler.pause", { workspaceId: runner.workspaceId });
      const handoverComments = await runner.waitFor("the native Auto-fix handover record", async () => {
        const comments = await fixture.runBd(["comments", ticketId, "--json"]);
        return comments.includes("Native auto-fix disabled; Factory resumes corrections from new feedback only.")
          ? comments
          : undefined;
      });
      const handover = await fixture.show(TICKET_KEY);
      expect(handoverComments).toContain("Native auto-fix disabled; Factory resumes corrections from new feedback only.");
      evidence.handover = { ticketStatus: handover.status, disabledJobId: autoFixJob.id };

      await removeAutomation(runner, autoFixJob.id);
      const malformed = buildNativeAutomationJob(automationTarget(repository, sessionKey, sessionId), "autoFix");
      const unknownJob = await addAutomation(runner, automationTarget(repository, sessionKey, sessionId), "autoFix", {
        ...malformed,
        declarationKey: malformed.declarationKey.replace(/:[0-9a-f]{64}:/u, ":unknown:") as string,
      });
      await runner.triggerPass();
      await runner.gateway.call("factory.scheduler.pause", { workspaceId: runner.workspaceId });
      const unknown = await runner.waitFor("unknown native Auto-fix detection", async () => {
        const status = await deliveryStatus(runner!, ticketId);
        return status.nativeAutomations?.autoFix?.state === "unknown" ? status : undefined;
      });
      expect(unknown.nativeAutomations).toMatchObject({ autoFix: { state: "unknown" } });
      evidence.unknownDetection = unknown.nativeAutomations;
      await removeAutomation(runner, unknownJob.id);

      const beforeReload = await readRuntimeMemory(runner.gateway.processId());
      await runner.gateway.call("plugins.reload", { plugins: [{ pluginId: "factory" }] });
      await runner.waitFor("Factory after plugin reload", async () => {
        try {
          await runner!.gateway.call("factory.viewer.workspaces.list", {});
          return true;
        } catch {
          return undefined;
        }
      });
      const afterReload = await readRuntimeMemory(runner.gateway.processId());
      await runner.gateway.restart();
      await runner.waitFor("Factory after Gateway restart", async () => {
        try {
          await runner!.gateway.call("factory.viewer.workspaces.list", {});
          return true;
        } catch {
          return undefined;
        }
      });
      const afterRestart = await readRuntimeMemory(runner.gateway.processId());
      evidence.memory = { beforeReload, afterReload, afterRestart };
      await runner.gateway.call("factory.scheduler.pause", { workspaceId: runner.workspaceId });
      await configureDeliveryPolicy(fixture.runBd);
      await runner.waitFor("the restored delivery policy after Gateway restart", async () => {
        const status = await deliveryStatus(runner!, ticketId);
        return status.blockers?.includes("delivery_policy_unavailable") ? undefined : status;
      });

      const target = automationTarget(repository, sessionKey, sessionId);
      const autoMergeJob = await addAutomation(runner, target, "autoMerge");
      await fixture.runBd(["config", "set", "custom.delivery.pull_request.merge", "manual"]);
      await runAutomation(runner, autoMergeJob.id);
      await waitForToolResultText(runner, sessionKey, "pull_request.merge is manual");
      const manualBlock = await deliveryStatus(runner, ticketId);
      evidence.manualMergeBlock = manualBlock;
      expect(await waitForToolResultText(runner, sessionKey, "pull_request.merge is manual"))
        .toContain("pull_request.merge is manual");
      expect((await readPullRequest(repository, pullRequestUrl)).state).toBe("OPEN");

      await fixture.runBd(["config", "set", "custom.delivery.pull_request.merge", "automatic"]);
      await configureDeliveryPolicy(fixture.runBd, { merge: "automatic" });
      await runAutomation(runner, autoMergeJob.id);
      const reviewBlock = await deliveryStatus(runner, ticketId);
      evidence.reviewBlock = reviewBlock;
      expect(await waitForToolResultText(runner, sessionKey, "required Factory review is missing"))
        .toContain("required Factory review is missing");
      await fixture.runBdAs(
        `openclaw-primary:${AGENT_ID}:${sessionKey}`,
        ["update", ticketId, "--if-assignee", AGENT_ID, "--if-status", "ready_to_integrate", "--status", "in_review"],
      );
      const reviewDispatch = await runner.gateway.call("factory.write.ticket.phaseDispatch", {
        workspaceId: runner.workspaceId,
        ticketId,
        phase: "review",
        initiator: "manual",
      }) as Record<string, any>;
      reviewerSessionKey = String(reviewDispatch.sessionKey ?? "");
      expect(reviewDispatch.state).toBe("accepted");
      expect(reviewerSessionKey).not.toBe("");
      await runner.waitFor("the dedicated reviewer CHECK to be recorded", async () => {
        const comments = await fixture.runBd(["comments", ticketId, "--json"]);
        return comments.includes(`PROGRESS: REVIEW: ${currentHead}: OK:`) ? comments : undefined;
      });
      await fixture.runBdAs(
        `openclaw-primary:${AGENT_ID}:${sessionKey}`,
        ["update", ticketId, "--if-assignee", AGENT_ID, "--if-status", "in_review", "--status", "ready_to_integrate"],
      );

      await repository.runGh([
        "pr", "merge", pullRequestUrl,
        "--merge", "--match-head-commit", currentHead,
      ]);
      await runner.waitFor("GitHub to merge the reviewed head", async () => {
        const view = await readPullRequest(repository, pullRequestUrl);
        return view.state === "MERGED" ? view : undefined;
      });
      evidence.merge = { jobId: autoMergeJob.id, state: "MERGED", head: currentHead };

      const autoArchiveJob = await addAutomation(runner, target, "autoArchive");
      await runner.triggerPass();
      await runAutomation(runner, autoArchiveJob.id);
      const retained = (await sessionRows(runner)).find((row) => sessionString(row, "key", "sessionKey") === sessionKey);
      expect(retained?.archived).not.toBe(true);
      const archiveBlock = await deliveryStatus(runner, ticketId);
      expect(archiveBlock.nativeAutomations).toMatchObject({ autoArchive: { state: "enabled" } });
      evidence.preCloseArchive = {
        sessionArchived: retained?.archived === true,
        status: archiveBlock.nativeAutomations,
      };

      await runner.gateway.call("factory.scheduler.start", {
        workspaceId: runner.workspaceId,
        boardFilter: scenario.board.key,
      });
      const integratorActor = `openclaw-integrator:${AGENT_ID}:live-integrator-session`;
      await fixture.runBdAs(integratorActor, [
        "comment",
        ticketId,
        `PROGRESS: DELIVERY: INTEGRATED: ${currentHead}: MERGED ${pullRequestUrl}; disposable live fixture verified on GitHub`,
      ]);
      await fixture.runBdAs(integratorActor, [
        "update",
        ticketId,
        "--if-assignee", AGENT_ID,
        "--if-status", "ready_to_integrate",
        "--status", "closed",
      ]);
      expect((await fixture.show(TICKET_KEY)).status).toBe("closed");
      await runAutomation(runner, autoArchiveJob.id);
      await runner.gateway.call("sessions.patch", {
        key: sessionKey,
        expectedSessionId: sessionId,
        archived: true,
      }).catch((error) => {
        evidence.postCloseArchiveRpcError = error instanceof Error ? error.message : String(error);
      });
      await runner.waitFor("the native Auto-archive turn to archive the exact session", async () => {
        const rows = await sessionRows(runner!);
        const match = rows.find((row) => sessionString(row, "key", "sessionKey") === sessionKey);
        return match?.archived === true ? rows : undefined;
      });
      evidence.archive = { jobId: autoArchiveJob.id, archived: true, preCloseBlock: true };
      evidence.cron = await runner.gateway.call("cron.list", { includeDisabled: true, limit: 200 });
      evidence.repositoryUrl = repository.url;
      evidence.pullRequestUrl = pullRequestUrl;
      evidence.currentHead = currentHead;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      if (failure && runner && sessionKey) {
        try {
          evidence.failureHistory = await runner.gateway.call("chat.history", {
            sessionKey,
            agentId: AGENT_ID,
            limit: 50,
          });
          evidence.providerRequests = runner.provider.requests.map((request) => ({
            ordinal: request.ordinal,
            body: request.body,
          }));
        } catch {
          // Preserve the original failure if the Gateway has already stopped.
        }
      }
      const cleanup = await repository?.close({ ...(failure ? { failure } : {}) });
      evidence.cleanup = cleanup;
      if (failure) {
        await retainIntegrationFailure({
          artifactName: "github-native-pr-automations",
          failure,
          diagnostics: evidence,
        });
      } else {
        await retainIntegrationEvidence({
          artifactName: "github-native-pr-automations",
          failure: null,
          diagnostics: evidence,
        });
      }
      await runner?.close(failure ? { failure } : undefined);
    }
  }, 15 * 60_000);
});

function automationTarget(
  repository: DisposableGitHubRepository,
  sessionKey: string,
  sessionId: string,
): {
  readonly agentId: string;
  readonly sessionKey: string;
  readonly sessionId: string;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
} {
  return {
    agentId: AGENT_ID,
    sessionKey,
    sessionId,
    owner: repository.owner,
    repo: repository.name,
    number: 1,
  };
}

async function configureDeliveryPolicy(
  runBd: SchedulerScenarioRunner["fixture"]["runBd"],
  options: { readonly merge?: "manual" | "automatic" } = {},
): Promise<void> {
  for (const [key, value] of Object.entries({
    "custom.delivery.review.max_rounds": "5",
    "custom.delivery.integration.handoff": "staged",
    "custom.delivery.integration_mode": "pull_request",
    "custom.delivery.target_branch": "main",
    "custom.delivery.pull_request.merge": options.merge ?? "manual",
    "custom.delivery.pull_request.method": "merge",
    "custom.delivery.review.required": "true",
    "custom.delivery.review.reviewer": "agent",
    "custom.delivery.review.independent": "true",
    "custom.delivery.review.agent": AGENT_ID,
    "custom.delivery.integration.trigger": "automatic",
    "custom.delivery.integration.execution": "linked_session_prompt",
    "custom.delivery.cleanup.after_integration": "manual",
    "custom.delivery.integration.recovery": "agent",
  })) {
    await runBd(["config", "set", key, value]);
  }
  await runBd(["config", "set", "custom.delivery.revision", options.merge === "automatic"
    ? "v2:8d730c5088ed65d40ff5237b2d6513c6"
    : "v2:b8b1a5a754433049ff76b2c0c0aed97d"]);
  await runBd(["config", "set", "custom.delivery.schema_version", "2"]);
}

async function bindPublication(
  runner: SchedulerScenarioRunner,
  input: {
    readonly ticketId: string;
    readonly sessionKey: string;
    readonly workspacePath: string;
    readonly branch: string;
    readonly currentHead: string;
    readonly pullRequestUrl: string;
    readonly requestId: string;
  },
): Promise<void> {
  const ticket = await runner.fixture.show(TICKET_KEY);
  const evidence = readDeliveryEvidenceMetadata(ticket.metadata);
  if (evidence.status !== "valid") throw new Error(`Live ticket delivery evidence is ${evidence.status}`);
  await runner.gateway.call("factory.write.delivery.publication", {
    workspaceId: runner.workspaceId,
    issueId: input.ticketId,
    expectedStatus: ticket.status,
    expectedAssignee: AGENT_ID,
    expectedEvidenceRevision: deliveryEvidenceRevision(evidence),
    publishingSession: { sessionKey: input.sessionKey, agentId: AGENT_ID },
    requestId: input.requestId,
    pullRequestUrl: input.pullRequestUrl,
    repositoryId: repositoryId(input.pullRequestUrl),
    workspacePath: input.workspacePath,
    branch: input.branch,
    sourceSha: input.currentHead,
    boundAt: new Date().toISOString(),
  });
}

async function addAutomation(
  runner: SchedulerScenarioRunner,
  target: Parameters<typeof buildNativeAutomationJob>[0],
  option: "autoFix" | "autoMerge" | "autoArchive",
  override?: NativeAutomationJobSpec,
): Promise<Record<string, any>> {
  const response = await runner.gateway.call("cron.add", override ?? buildNativeAutomationJob(target, option)) as Record<string, any>;
  const job = (response.job ?? response) as Record<string, any>;
  expect(job.id).toBeTypeOf("string");
  return job;
}

async function findAutomation(
  runner: SchedulerScenarioRunner,
  target: Parameters<typeof buildNativeAutomationJob>[0],
  option: "autoFix" | "autoMerge" | "autoArchive",
): Promise<Record<string, any> | undefined> {
  const expected = buildNativeAutomationJob(target, option).declarationKey;
  const response = await runner.gateway.call("cron.list", {
    includeDisabled: true,
    limit: 200,
  }) as { jobs?: readonly Record<string, any>[] };
  return response.jobs?.find((job) => job.declarationKey === expected);
}

async function sendPrimaryPrompt(
  runner: SchedulerScenarioRunner,
  sessionKey: string,
  message: string,
): Promise<void> {
  const before = actionRequestCount(runner);
  await runner.gateway.call("chat.send", {
    sessionKey,
    agentId: AGENT_ID,
    idempotencyKey: randomUUID(),
    message,
  });
  await waitForActionRequests(runner, before + 2);
}

async function updateAutomation(
  runner: SchedulerScenarioRunner,
  job: Record<string, any>,
  enabled: boolean,
): Promise<void> {
  await runner.gateway.call("cron.update", {
    id: job.id,
    expectedConfigRevision: job.configRevision,
    patch: { enabled },
  });
}

async function removeAutomation(runner: SchedulerScenarioRunner, jobId: string): Promise<void> {
  await runner.gateway.call("cron.remove", { id: jobId });
}

async function runAutomation(runner: SchedulerScenarioRunner, jobId: string): Promise<void> {
  await runner.gateway.call("cron.run", {
    id: jobId,
    mode: "force",
    waitTimeoutMs: 120_000,
  });
}

async function deliveryStatus(runner: SchedulerScenarioRunner, ticketId: string): Promise<any> {
  return runner.gateway.call("factory.viewer.delivery.status", {
    workspaceId: runner.workspaceId,
    issueId: ticketId,
    refresh: true,
  });
}

async function waitForActionRequests(
  runner: SchedulerScenarioRunner,
  count: number,
  timeoutMs = 60_000,
): Promise<void> {
  await runner.waitFor(`${count} deterministic action requests`, async () =>
    actionRequestCount(runner) >= count ? true : undefined, timeoutMs);
}

function actionRequestCount(runner: SchedulerScenarioRunner): number {
  return runner.provider.requests.filter((request) => {
    if (!request.body || typeof request.body !== "object" || !("tools" in request.body)) return false;
    return Array.isArray(request.body.tools) && request.body.tools.length > 0;
  }).length;
}

async function sessionRows(runner: SchedulerScenarioRunner): Promise<readonly Record<string, any>[]> {
  const response = await runner.gateway.call("sessions.list", {
    rowMode: "compact",
    limit: 100,
    archived: "all",
  }) as {
    rows?: readonly Record<string, any>[];
    sessions?: readonly Record<string, any>[];
  };
  return response.rows ?? response.sessions ?? [];
}

async function latestToolResultText(
  runner: SchedulerScenarioRunner,
  sessionKey: string,
): Promise<string> {
  const history = await runner.gateway.call("chat.history", {
    sessionKey,
    agentId: AGENT_ID,
    limit: 50,
  }) as { messages?: ReadonlyArray<Record<string, any>> };
  for (const message of [...(history.messages ?? [])].reverse()) {
    if (message.role !== "toolResult") continue;
    const content = message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      const text = content.map((item) => item?.text).filter(Boolean).join("\n");
      if (text) return text;
    }
  }
  throw new Error(`No tool result found for ${sessionKey}`);
}

async function waitForToolResultText(
  runner: SchedulerScenarioRunner,
  sessionKey: string,
  expected: string,
): Promise<string> {
  return runner.waitFor(`tool result containing ${JSON.stringify(expected)}`, async () => {
    try {
      const text = await latestToolResultText(runner, sessionKey);
      return text.includes(expected) ? text : undefined;
    } catch {
      return undefined;
    }
  }, 120_000);
}

async function waitForPullRequest(
  repository: DisposableGitHubRepository,
  branch: string,
  timeoutMs = 120_000,
): Promise<{ readonly url: string; readonly number: number }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = JSON.parse(await repository.runGh([
      "pr", "list", "--repo", repository.fullName, "--head", branch,
      "--state", "open", "--json", "url,number", "--limit", "10",
    ])) as Array<{ url: string; number: number }>;
    if (rows.length === 1) return rows[0]!;
    await delay(500);
  }
  throw new Error(`Timed out waiting for the disposable pull request on ${repository.fullName}:${branch}`);
}

async function readPullRequest(
  repository: DisposableGitHubRepository,
  url: string,
): Promise<{ state: string; headRefOid: string; statusCheckRollup: Array<{ state?: string; conclusion?: string }> }> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return JSON.parse(await repository.runGh([
        "pr", "view", url, "--json", "state,headRefOid,statusCheckRollup",
      ])) as { state: string; headRefOid: string; statusCheckRollup: Array<{ state?: string; conclusion?: string }> };
    } catch (error) {
      lastError = error;
      await delay(1_000 * (attempt + 1));
    }
  }
  throw lastError;
}

async function waitForCheckState(
  repository: DisposableGitHubRepository,
  url: string,
  expected: "FAILURE" | "SUCCESS",
): Promise<void> {
  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline) {
    const view = await readPullRequest(repository, url);
    const states = view.statusCheckRollup.map((check) => check.conclusion ?? check.state);
    if (states.length > 0 && states.every((state) => state === expected)) return;
    await delay(2_000);
  }
  throw new Error(`Timed out waiting for ${expected} checks on ${url}`);
}

function repositoryId(url: string): string {
  const parsed = new URL(url);
  return `${parsed.hostname}${parsed.pathname.split("/pull/")[0]}`;
}

function sessionString(row: Record<string, unknown>, ...keys: readonly string[]): string {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value) return value;
  }
  throw new Error(`Session row is missing ${keys.join(" or ")}: ${JSON.stringify(row)}`);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
