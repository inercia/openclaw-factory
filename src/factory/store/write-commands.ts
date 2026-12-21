/**
 * Allowlisted write commands for the authorized surface.
 *
 * Every flag is composed here, never supplied by a caller. The two invariants
 * this module exists to keep are: a caller value never becomes a flag name, and
 * no command ever carries `--force` for claims, `--cascade` for deletes,
 * `--global` or a database override. Design: docs/reference/security.md.
 */

import { isDashboardPromptConfigKey } from "../../shared/dashboard-prompt-keys.ts";
import {
  DELIVERY_EVIDENCE_METADATA_KEY,
  DELIVERY_POLICY_KEY_LIST,
  type DeliveryPolicyConfigKey,
} from "../delivery/delivery-keys.ts";

export const WRITABLE_STATUSES = [
  "open",
  "in_progress",
  "blocked",
  "deferred",
  "closed",
  "pinned",
  "hooked",
  // Delivery statuses (both wip); the store must define them in status.custom.
  "in_review",
  "ready_to_integrate",
] as const;

export type WritableStatus = (typeof WRITABLE_STATUSES)[number];

const ISSUE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BOARD_KEY = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const MAX_REASON = 2000;
/** Gateway agent ids: stable, printable, no shell metacharacters. */
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Allowlisted editable fields; anything else is rejected, not ignored. */
export interface FactoryFieldPatch {
  readonly title?: string;
  readonly description?: string;
  readonly acceptance?: string;
  readonly design?: string;
  readonly notes?: string;
  readonly priority?: number;
  readonly type?: string;
  readonly addLabels?: readonly string[];
  readonly removeLabels?: readonly string[];
  /** Parent ticket; an empty string removes the current parent. */
  readonly parent?: string;
  /** Absolute git worktree to record; an empty string clears both keys. */
  readonly worktree?: string;
  /** Branch recorded with the worktree; rejected without a worktree path. */
  readonly worktreeBranch?: string;
  /** Primary checkout for the ticket, or empty to clear it. */
  readonly repository?: string;
  /** Per-ticket checkout intent paired with `repository`. */
  readonly worktreeMode?: "managed" | "none";
  /** Per-ticket integration intent; empty removes the override. */
  readonly integrationChoice?: "merge" | "pull_request" | "none" | "";
  readonly requireVerification?: boolean | null;
  readonly requireIntegration?: boolean | null;
  /** Absolute fallback working directory; empty clears the metadata key. */
  readonly workdir?: string;
  /** Managed worktree base ref override; empty clears the metadata key. */
  readonly worktreeBaseRef?: string;
  /** Managed worktree name prefix; empty clears the metadata key. */
  readonly worktreeName?: string;
  /** True sets `factory.manualOnly`; false removes it. */
  readonly manualOnly?: boolean;
  /** Non-authoritative latest dispatch-order cache written after an outcome. */
  readonly deliveryOrder?: string;
}

export interface FactoryUpdateGuard {
  /** Live classification and session facts supplied by the Gateway update path. */
  readonly noCheckout: boolean;
  readonly status: string;
  readonly hasPrimaryLink: boolean;
}

const NON_CODE_RECLASSIFICATION_MESSAGE =
  "Close this non-code ticket and file a code ticket before changing it into repository-backed work.";

/** Refuse only patches that would upgrade an active no-checkout ticket. */
export function assertNoCheckoutReclassification(
  patch: FactoryFieldPatch,
  guard: FactoryUpdateGuard,
): void {
  if (!guard.noCheckout || (guard.status === "open" && !guard.hasPrimaryLink)) return;
  const setsRepository = typeof patch.repository === "string" && patch.repository.trim() !== "";
  const setsManaged = patch.worktreeMode === "managed";
  const setsLegacyWorktree = (typeof patch.worktree === "string" && patch.worktree.trim() !== "") ||
    (typeof patch.worktreeBranch === "string" && patch.worktreeBranch.trim() !== "");
  const leavesNonCode = patch.integrationChoice !== undefined && patch.integrationChoice !== "none";
  if (setsRepository || setsManaged || setsLegacyWorktree || leavesNonCode) {
    throw new WriteCommandError("NO_CHECKOUT_RECLASSIFICATION", NON_CODE_RECLASSIFICATION_MESSAGE);
  }
}

export const EDITABLE_TYPES = [
  "bug",
  "feature",
  "task",
  "epic",
  "chore",
  "decision",
  "spike",
  "story",
  "milestone",
] as const;

const DEPENDENCY_TYPES = [
  "blocks",
  "tracks",
  "related",
  "parent-child",
  "discovered-from",
  "until",
  "caused-by",
  "validates",
  "relates-to",
  "supersedes",
] as const;

const LIMITS = { title: 200, text: 65_536, label: 64, labels: 32 } as const;

export class WriteCommandError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "WriteCommandError";
    this.code = code;
  }
}

export type FactoryWriteRequest =
  | {
      /** Guarded wake of a dated defer; assignee and all other fields stay unchanged. */
      readonly kind: "wake";
      readonly id: string;
    }
  | {
      readonly kind: "status";
      readonly id: string;
      readonly status: WritableStatus;
      readonly expectedStatus: WritableStatus;
      readonly expectedAssignee?: string;
      readonly reason?: string;
    }
  | {
      readonly kind: "create";
      readonly title: string;
      readonly status: WritableStatus;
      readonly priority?: number;
      readonly type?: string;
      readonly labels?: readonly string[];
      readonly assignee?: string;
      readonly description?: string;
      readonly repository?: string;
      readonly worktreeMode?: "managed" | "none";
      readonly integrationChoice?: "merge" | "pull_request" | "none";
      readonly requireVerification?: boolean;
      readonly requireIntegration?: boolean;
      /** Exact board epic resolved by the Gateway in the selected store. */
      readonly parentId?: string;
      /** Client token so a retried create can be reconciled instead of duplicated. */
      readonly externalRef?: string;
    }
  | {
      readonly kind: "update";
      readonly id: string;
      readonly expectedStatus: WritableStatus;
      readonly patch: FactoryFieldPatch;
      /** Internal live facts; callers cannot provide this through the public patch. */
      readonly noCheckoutGuard?: FactoryUpdateGuard;
    }
  | {
      readonly kind: "assign";
      readonly id: string;
      /** Gateway agent id, or the empty string to unassign. */
      readonly assignee: string;
      /** Guard: the assignee the caller rendered from; empty means unassigned. */
      readonly expectedAssignee?: string;
      /** Repair also guards the claim/status observed by the server. */
      readonly expectedStatus?: WritableStatus;
    }
  | {
      /** Appends one comment; bd comments are append-only. */
      readonly kind: "comment";
      readonly id: string;
      readonly text: string;
      /** Trusted internal actor override; never exposed by the public RPC. */
      readonly actor?: string;
    }
  | {
      /**
       * Marks the ticket as owned by this scheduler before a session exists, so a
       * restart or a second coordinator can see the ownership (ob-3i5.26.2).
       */
      readonly kind: "scheduler";
      readonly id: string;
      /** Stable per-launch token; empty clears the ownership. */
      readonly token: string;
    }
  | {
      /** Writes one delivery-policy or store-metadata config key. */
      readonly kind: "config";
      readonly action: "set" | "unset";
      readonly key:
        | DeliveryPolicyConfigKey
        | `custom.openclaw.store.${string}`
        | `custom.openclaw.dashboard.${string}`;
      readonly value?: string;
    }
  | {
      /** Persist versioned delivery evidence with status/ownership guards. */
      readonly kind: "delivery";
      readonly id: string;
      readonly evidence: string;
      readonly expectedStatus: WritableStatus;
      readonly expectedAssignee: string;
      readonly status?: WritableStatus;
      /** Rebuild-only append-only audit note, written in the same guarded update. */
      readonly auditNote?: string;
    }
  | {
      /** One atomic phase of first-open delivery setup. */
      readonly kind: "delivery_setup";
      readonly values: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "delete";
      readonly id: string;
      readonly confirmation: string;
    }
  | {
      readonly kind: "dependencyAdd";
      readonly id: string;
      readonly dependsOnId: string;
      readonly type?:
        | "blocks"
        | "tracks"
        | "related"
        | "parent-child"
        | "discovered-from"
        | "until"
        | "caused-by"
        | "validates"
        | "relates-to"
        | "supersedes";
    }
  | {
      readonly kind: "dependencyRemove";
      readonly id: string;
      readonly dependsOnId: string;
    }
  | {
      readonly kind: "boardCreate";
      readonly key: string;
      readonly title: string;
      readonly icon?: string;
      readonly color?: string;
    }
  | {
      readonly kind: "boardUpdate";
      readonly id: string;
      readonly key: string;
      readonly marker: "openclawFactory" | "openclawBeads";
      readonly title?: string;
      /** Final marker presentation, after applying clears and partial patches. */
      readonly icon?: string;
      readonly color?: string;
    }
  | {
      readonly kind: "boardDelete";
      readonly id: string;
    };

export function assertIssueId(value: unknown): string {
  if (typeof value !== "string" || !ISSUE_ID.test(value)) {
    throw new WriteCommandError("INVALID_REQUEST", "Issue id is not valid");
  }
  return value;
}

const COMMENT_ACTOR = /^openclaw-(operator|primary|reviewer|integrator):[^\s]+$/;

export function assertCommentActor(value: unknown): string {
  if (typeof value !== "string" || !COMMENT_ACTOR.test(value)) {
    throw new WriteCommandError("INVALID_REQUEST", "Comment actor is not valid");
  }
  return value;
}

export function assertWritableStatus(value: unknown): WritableStatus {
  if (typeof value !== "string" || !(WRITABLE_STATUSES as readonly string[]).includes(value)) {
    throw new WriteCommandError("INVALID_REQUEST", "Status is not writable");
  }
  return value as WritableStatus;
}

export interface ComposedWrite {
  readonly args: string[];
  readonly stdin?: string;
}

function assertLabel(value: unknown): void {
  if (typeof value !== "string" || !value || value.length > LIMITS.label || /[,\n]/.test(value)) {
    throw new WriteCommandError("INVALID_REQUEST", "Label is not valid");
  }
}

const MAX_CONFIG_VALUE = 256;
const CONFIG_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,255}$/;

function assertDeliveryPolicyConfigKey(value: unknown): DeliveryPolicyConfigKey {
  if (
    typeof value !== "string" ||
    !(DELIVERY_POLICY_KEY_LIST as readonly string[]).includes(value)
  ) {
    throw new WriteCommandError("INVALID_REQUEST", "Config key is not part of the delivery policy");
  }
  return value as DeliveryPolicyConfigKey;
}

function assertDeliveryConfigValue(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CONFIG_VALUE) {
    throw new WriteCommandError("INVALID_REQUEST", "Config value is not valid");
  }
  if (!CONFIG_VALUE.test(value)) {
    throw new WriteCommandError("INVALID_REQUEST", "Config value has invalid characters");
  }
  return value;
}

function assertStatusConfigValue(value: unknown): string {
  if (typeof value !== "string" || value.length > 4096 || /[\u0000\r\n]/.test(value)) {
    throw new WriteCommandError("INVALID_REQUEST", "Status config value is not valid");
  }
  return value;
}

function assertText(value: unknown, field: string): void {
  if (typeof value !== "string" || value.length > LIMITS.text) {
    throw new WriteCommandError("INVALID_REQUEST", `${field} is too large`);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) {
    throw new WriteCommandError("INVALID_REQUEST", `${field} has control characters`);
  }
}

function assertBoardKey(value: unknown): string {
  if (typeof value !== "string" || !BOARD_KEY.test(value)) {
    throw new WriteCommandError("INVALID_REQUEST", "Board key is not valid");
  }
  return value;
}

function assertBoardTitle(value: unknown): string {
  if (typeof value !== "string") {
    throw new WriteCommandError("INVALID_REQUEST", "Board name must be a string");
  }
  const title = value.trim();
  if (!title || title.length > 120 || /[\r\n]/.test(title)) {
    throw new WriteCommandError(
      "INVALID_REQUEST",
      "Board name must be one line of 1 to 120 characters",
    );
  }
  return title;
}

function assertBoardAppearance(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new WriteCommandError("INVALID_REQUEST", `Board ${field} must be a string`);
  }
  const text = value.trim();
  if (!text || text.length > 64 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new WriteCommandError("INVALID_REQUEST", `Board ${field} is not valid`);
  }
  return text;
}

/** Longest absolute worktree path the write surface accepts. */
const MAX_WORKTREE_PATH = 4096;
/** Conservative git branch shape; the store still owns the final decision. */
const WORKTREE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

function assertWorktreePath(value: unknown): string {
  if (typeof value !== "string") {
    throw new WriteCommandError("INVALID_REQUEST", "Worktree must be a string");
  }
  const path = value.trim();
  if (!path) return "";
  if (!path.startsWith("/")) {
    throw new WriteCommandError("INVALID_REQUEST", "Worktree must be an absolute path");
  }
  if (path.length > MAX_WORKTREE_PATH) {
    throw new WriteCommandError("INVALID_REQUEST", "Worktree path is too long");
  }
  if (/[\u0000-\u001f\u007f]/.test(path)) {
    throw new WriteCommandError("INVALID_REQUEST", "Worktree path has control characters");
  }
  return path;
}

function assertAbsoluteMetadataPath(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new WriteCommandError("INVALID_REQUEST", `${label} must be a string`);
  }
  const path = assertWorktreePath(value);
  if (path && path.split("/").includes("..")) {
    throw new WriteCommandError("INVALID_REQUEST", `${label} contains a traversal segment`);
  }
  return path;
}

const MAX_METADATA_REF = 255;
const WORKTREE_REF_SPECIAL = new Set(["~", "^", ":", "?", "*", "[", "]", "\\"]);

function assertWorktreeBaseRef(value: unknown): string {
  if (typeof value !== "string") {
    throw new WriteCommandError("INVALID_REQUEST", "worktreeBaseRef must be a string");
  }
  const ref = value.trim();
  if (!ref) return "";
  if (
    ref.length > MAX_METADATA_REF ||
    [...ref].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x20 || code === 0x7f || WORKTREE_REF_SPECIAL.has(character);
    }) ||
    ref.startsWith("-") ||
    ref.startsWith(".") ||
    ref.endsWith("/") ||
    ref.endsWith(".") ||
    ref.includes("..") ||
    ref.includes("@{") ||
    ref.endsWith(".lock")
  ) {
    throw new WriteCommandError("INVALID_REQUEST", "worktreeBaseRef is not a usable ref");
  }
  return ref;
}

function assertWorktreeName(value: unknown): string {
  if (typeof value !== "string") {
    throw new WriteCommandError("INVALID_REQUEST", "worktreeName must be a string");
  }
  const name = value.trim();
  if (!name) return "";
  if (name.length > 41 || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    throw new WriteCommandError("INVALID_REQUEST", "worktreeName is not a usable prefix");
  }
  return name;
}

function assertWorktreeMode(value: unknown): "managed" | "none" {
  if (value !== "managed" && value !== "none") {
    throw new WriteCommandError("INVALID_REQUEST", 'worktreeMode must be "managed" or "none"');
  }
  return value;
}

function assertIntegrationChoice(value: unknown): "merge" | "pull_request" | "none" {
  if (value !== "merge" && value !== "pull_request" && value !== "none") {
    throw new WriteCommandError("INVALID_REQUEST", 'factory.integration must be "merge", "pull_request" or "none"');
  }
  return value;
}

function assertWorktreeBranch(value: unknown): string {
  if (typeof value !== "string") {
    throw new WriteCommandError("INVALID_REQUEST", "Worktree branch must be a string");
  }
  const branch = value.trim();
  if (!branch) return "";
  if (
    !WORKTREE_BRANCH.test(branch) ||
    branch.includes("..") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".lock")
  ) {
    throw new WriteCommandError("INVALID_REQUEST", "Worktree branch has invalid characters");
  }
  return branch;
}

/**
 * Composes the argv for one write. Status and assign return a bare array for
 * compatibility with the callers that never need stdin; update returns the pair
 * because long text travels over stdin rather than argv.
 */
export function buildWriteArguments(request: FactoryWriteRequest): string[] | ComposedWrite {
  switch (request.kind) {
    case "wake": {
      const id = assertIssueId(request.id);
      return [
        "update",
        id,
        "--status",
        "open",
        "--defer",
        "",
        "--if-status",
        "deferred",
        "--json",
      ];
    }
    case "status": {
      const id = assertIssueId(request.id);
      const status = assertWritableStatus(request.status);
      const expected = assertWritableStatus(request.expectedStatus);
      const expectedAssignee = request.expectedAssignee;
      if (expectedAssignee !== undefined && expectedAssignee !== "" && !AGENT_ID.test(expectedAssignee)) {
        throw new WriteCommandError("INVALID_REQUEST", "Expected assignee is not a valid agent id");
      }
      const reason = request.reason?.trim();
      if (reason !== undefined) {
        if (reason.length > MAX_REASON) {
          throw new WriteCommandError("INVALID_REQUEST", "Close reason is too long");
        }
        if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(reason)) {
          throw new WriteCommandError("INVALID_REQUEST", "Close reason has control characters");
        }
      }
      // `bd update --status closed` is a generic field update. Beads treats a
      // live blocker as a close refusal there and expects the dedicated close
      // command (without --force) to run its normal closure checks. Keep the
      // status guard at the Gateway and use `close` as the authoritative
      // command so a blocked ticket can actually be closed from the board.
      if (status === "closed") {
        return [
          "close",
          id,
          ...(reason ? ["--reason", reason] : []),
          "--json",
        ];
      }
      return [
        "update",
        id,
        "--status",
        status,
        "--if-status",
        expected,
        ...(expectedAssignee !== undefined ? ["--if-assignee", expectedAssignee] : []),
        // bd update has no --reason; the note carries the why without losing the guard.
        ...(reason ? ["--append-notes", reason] : []),
        "--json",
      ];
    }
    case "create": {
      const title = request.title.trim();
      if (!title || title.length > LIMITS.title || /[\r\n]/.test(title)) {
        throw new WriteCommandError("INVALID_REQUEST", "Title must be one line of 1 to 200 characters");
      }
      const status = assertWritableStatus(request.status);
      const args = ["create", "--title", title, "--status", status];
      if (request.parentId !== undefined) {
        args.push("--parent", assertIssueId(request.parentId));
      }
      if (request.priority !== undefined) {
        if (!Number.isInteger(request.priority) || request.priority < 0 || request.priority > 4) {
          throw new WriteCommandError("INVALID_REQUEST", "Priority must be an integer from 0 to 4");
        }
        args.push("--priority", String(request.priority));
      }
      if (request.type !== undefined) {
        if (!(EDITABLE_TYPES as readonly string[]).includes(request.type)) {
          throw new WriteCommandError("INVALID_REQUEST", "Type is not supported");
        }
        args.push("--type", request.type);
      }
      if (request.labels?.length) {
        if (request.labels.length > LIMITS.labels) {
          throw new WriteCommandError("INVALID_REQUEST", "Too many labels");
        }
        for (const label of request.labels) assertLabel(label);
        args.push("--labels", request.labels.join(","));
      }
      if (request.assignee !== undefined && request.assignee !== "") {
        if (!AGENT_ID.test(request.assignee)) {
          throw new WriteCommandError("INVALID_REQUEST", "Assignee is not a valid agent id");
        }
        args.push("--assignee", request.assignee);
      }
      if (request.externalRef !== undefined) {
        if (!/^ui:[A-Za-z0-9-]{8,64}$/.test(request.externalRef)) {
          throw new WriteCommandError("INVALID_REQUEST", "External ref is not a UI token");
        }
        args.push("--external-ref", request.externalRef);
      }
      if (request.description !== undefined) {
        assertText(request.description, "description");
        args.push("--body-file", "-");
      }
      const metadata: Record<string, unknown> = {};
      if (request.repository !== undefined) {
        const repository = assertAbsoluteMetadataPath(request.repository, "Repository");
        if (!repository) {
          throw new WriteCommandError("INVALID_REQUEST", "Repository cannot be empty on create");
        }
        metadata["factory.repo"] = repository;
        metadata.worktreeMode = assertWorktreeMode(request.worktreeMode ?? "managed");
      } else if (request.worktreeMode !== undefined) {
        throw new WriteCommandError("INVALID_REQUEST", "A worktree mode needs a repository");
      }
      if (request.integrationChoice !== undefined) {
        metadata["factory.integration"] = assertIntegrationChoice(request.integrationChoice);
      }
      for (const key of ["requireVerification", "requireIntegration"] as const) {
        if (request[key] !== undefined) metadata[`factory.${key}`] = request[key];
      }
      if (Object.keys(metadata).length) args.push("--metadata", JSON.stringify(metadata));
      args.push("--json");
      return { args, stdin: request.description };
    }
    case "update": {
      const id = assertIssueId(request.id);
      const expected = assertWritableStatus(request.expectedStatus);
      const patch = request.patch ?? {};
      if (request.noCheckoutGuard) {
        assertNoCheckoutReclassification(patch, request.noCheckoutGuard);
      }
      const args = ["update", id, "--if-status", expected];

      if (patch.title !== undefined) {
        const title = patch.title.trim();
        if (!title || title.length > LIMITS.title || /[\r\n]/.test(title)) {
          throw new WriteCommandError("INVALID_REQUEST", "Title must be one line of 1 to 200 characters");
        }
        args.push("--title", title);
      }
      if (patch.priority !== undefined) {
        if (!Number.isInteger(patch.priority) || patch.priority < 0 || patch.priority > 4) {
          throw new WriteCommandError("INVALID_REQUEST", "Priority must be an integer from 0 to 4");
        }
        args.push("--priority", String(patch.priority));
      }
      if (patch.type !== undefined) {
        if (!(EDITABLE_TYPES as readonly string[]).includes(patch.type)) {
          throw new WriteCommandError("INVALID_REQUEST", "Type is not supported");
        }
        args.push("--type", patch.type);
      }
      for (const [field, flag] of [
        ["acceptance", "--acceptance"],
      ] as const) {
        const value = patch[field];
        if (value !== undefined) {
          assertText(value, field);
          args.push(flag, value);
        }
      }
      if (patch.worktree !== undefined) {
        const worktree = assertWorktreePath(patch.worktree);
        if (worktree === "") {
          // An empty path clears both keys; a stale branch sent with it goes too.
          if (patch.worktreeBranch !== undefined) assertWorktreeBranch(patch.worktreeBranch);
          args.push("--unset-metadata", "worktree", "--unset-metadata", "worktreeBranch");
        } else {
          args.push("--set-metadata", `worktree=${worktree}`);
          if (patch.worktreeBranch !== undefined) {
            const branch = assertWorktreeBranch(patch.worktreeBranch);
            args.push(
              ...(branch
                ? ["--set-metadata", `worktreeBranch=${branch}`]
                : ["--unset-metadata", "worktreeBranch"]),
            );
          }
        }
      } else if (patch.worktreeBranch !== undefined) {
        throw new WriteCommandError("INVALID_REQUEST", "A worktree branch needs a worktree path");
      }
      if (patch.repository !== undefined) {
        const repository = assertAbsoluteMetadataPath(patch.repository, "Repository");
        args.push(
          ...(repository
            ? ["--set-metadata", `factory.repo=${repository}`]
            : ["--unset-metadata", "factory.repo"]),
        );
        if (patch.worktreeMode === undefined) {
          args.push(
            ...(repository
              ? ["--set-metadata", "worktreeMode=managed"]
              : ["--unset-metadata", "worktreeMode"]),
          );
        }
      }
      if (patch.worktreeMode !== undefined) {
        args.push(
          "--set-metadata",
          `worktreeMode=${assertWorktreeMode(patch.worktreeMode)}`,
        );
      }
      for (const key of ["requireVerification", "requireIntegration"] as const) {
        const value = patch[key];
        if (value === undefined) continue;
        if (value === null) args.push("--unset-metadata", `factory.${key}`);
        else if (typeof value === "boolean") args.push("--set-metadata", `factory.${key}=${value}`);
        else throw new WriteCommandError("INVALID_REQUEST", `${key} must be a boolean or null`);
      }
      if (patch.integrationChoice !== undefined) {
        args.push(
          ...(patch.integrationChoice === ""
            ? ["--unset-metadata", "factory.integration"]
            : ["--set-metadata", `factory.integration=${assertIntegrationChoice(patch.integrationChoice)}`]),
        );
      }
      if (patch.workdir !== undefined) {
        const workdir = assertAbsoluteMetadataPath(patch.workdir, "Working directory");
        args.push(
          ...(workdir
            ? ["--set-metadata", `factory.workdir=${workdir}`]
            : ["--unset-metadata", "factory.workdir"]),
        );
      }
      if (patch.worktreeBaseRef !== undefined) {
        const baseRef = assertWorktreeBaseRef(patch.worktreeBaseRef);
        args.push(
          ...(baseRef
            ? ["--set-metadata", `worktreeBaseRef=${baseRef}`]
            : ["--unset-metadata", "worktreeBaseRef"]),
        );
      }
      if (patch.worktreeName !== undefined) {
        const name = assertWorktreeName(patch.worktreeName);
        args.push(
          ...(name
            ? ["--set-metadata", `worktreeName=${name}`]
            : ["--unset-metadata", "worktreeName"]),
        );
      }
      if (patch.manualOnly !== undefined) {
        if (typeof patch.manualOnly !== "boolean") {
          throw new WriteCommandError("INVALID_REQUEST", "manualOnly must be a boolean");
        }
        args.push(
          ...(patch.manualOnly
            ? ["--set-metadata", "factory.manualOnly=true"]
            : ["--unset-metadata", "factory.manualOnly"]),
        );
      }
      if (patch.deliveryOrder !== undefined) {
        assertText(patch.deliveryOrder, "deliveryOrder");
        args.push("--set-metadata", `beads.delivery.order=${patch.deliveryOrder}`);
      }
      const added = patch.addLabels ?? [];
      const removed = patch.removeLabels ?? [];
      if (added.length + removed.length > LIMITS.labels) {
        throw new WriteCommandError("INVALID_REQUEST", "Too many label changes");
      }
      for (const label of added) {
        assertLabel(label);
        args.push("--add-label", label);
      }
      for (const label of removed) {
        assertLabel(label);
        args.push("--remove-label", label);
      }
      if (patch.parent !== undefined) {
        const parent = patch.parent === "" ? "" : assertIssueId(patch.parent);
        args.push("--parent", parent);
      }
      // Notes append; description and design go over stdin so argv stays small.
      if (patch.notes !== undefined) {
        assertText(patch.notes, "notes");
        args.push("--append-notes", patch.notes);
      }
      const stdinField = patch.description ?? patch.design;
      if (patch.description !== undefined && patch.design !== undefined) {
        throw new WriteCommandError(
          "INVALID_REQUEST",
          "Only one long field can be sent per request",
        );
      }
      if (patch.description !== undefined) {
        assertText(patch.description, "description");
        args.push("--body-file", "-");
      }
      if (patch.design !== undefined) {
        assertText(patch.design, "design");
        args.push("--design-file", "-");
      }
      args.push("--json");
      return { args, stdin: stdinField };
    }
    case "comment": {
      const id = assertIssueId(request.id);
      const actor = request.actor === undefined ? undefined : assertCommentActor(request.actor);
      const text = request.text.trim();
      if (!text) {
        throw new WriteCommandError("INVALID_REQUEST", "A comment cannot be empty");
      }
      if (text.length > LIMITS.text) {
        throw new WriteCommandError("INVALID_REQUEST", "Comment is too large");
      }
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) {
        throw new WriteCommandError("INVALID_REQUEST", "Comment has control characters");
      }
      // Text over stdin: no argv limits, no flag smuggling.
      return {
        args: [
          ...(actor === undefined ? [] : ["--actor", actor]),
          "comment",
          id,
          "--stdin",
          "--json",
        ],
        stdin: text,
      };
    }
    case "dependencyAdd": {
      const id = assertIssueId(request.id);
      const dependsOnId = assertIssueId(request.dependsOnId);
      if (request.type !== undefined && !(DEPENDENCY_TYPES as readonly string[]).includes(request.type)) {
        throw new WriteCommandError("INVALID_REQUEST", "Dependency type is not supported");
      }
      return [
        "dep",
        "add",
        id,
        dependsOnId,
        ...(request.type ? ["--type", request.type] : []),
        "--json",
      ];
    }
    case "dependencyRemove": {
      return [
        "dep",
        "remove",
        assertIssueId(request.id),
        assertIssueId(request.dependsOnId),
        "--json",
      ];
    }
    case "scheduler": {
      const id = assertIssueId(request.id);
      const token = request.token.trim();
      if (token !== "" && !/^[A-Za-z0-9:._-]{3,200}$/.test(token)) {
        throw new WriteCommandError("INVALID_REQUEST", "Scheduler token is not valid");
      }
      // Written before the launch, cleared after the slot is released.
      return ["update", id, "--set-metadata", `factory.scheduler=${token}`, "--json"];
    }
    case "assign": {
      const id = assertIssueId(request.id);
      const assignee = request.assignee ?? "";
      if (assignee !== "" && !AGENT_ID.test(assignee)) {
        throw new WriteCommandError("INVALID_REQUEST", "Assignee is not a valid agent id");
      }
      const expected = request.expectedAssignee;
      if (expected !== undefined && expected !== "" && !AGENT_ID.test(expected)) {
        throw new WriteCommandError("INVALID_REQUEST", "Expected assignee is not a valid agent id");
      }
      // bd assign is only a shorthand; its flags do not include --if-assignee.
      // Use update so assignment and the holder check remain one atomic write.
      return [
        "update",
        id,
        "--assignee",
        assignee,
        ...(expected !== undefined ? ["--if-assignee", expected] : []),
        ...(request.expectedStatus ? ["--if-status", assertWritableStatus(request.expectedStatus)] : []),
        "--json",
      ];
    }
    case "config": {
      const storeKey = /^custom\.openclaw\.store\.(?:schemaVersion|name|icon|description|columns\.(?:hideEmpty|autoCollapseEmpty))$/.test(request.key);
      // Dashboard settings carry prompt text and action lists, so they get the
      // larger value budget; the key shape stays an allowlist.
      const dashboardKey = isDashboardPromptConfigKey(request.key)
        || /^custom\.openclaw\.dashboard\.(?:schemaVersion|sessions\.(?:group|wakeUpEnabled|archiveOnDeparture|archiveOnDepartureIdleMs|openAfterStart|worktree|worktreeBaseRef|worktreeName)|scheduler\.(?:capacity|cleanupOrphanSessions|autoCloseCompletedEpics|unblockWhenDependenciesClosed)|deferrals\.autoWake)$/.test(request.key);
      const key = storeKey || dashboardKey ? request.key : assertDeliveryPolicyConfigKey(request.key);
      if (request.action === "unset") return ["config", "unset", key, "--json"];
      if (storeKey || dashboardKey) {
        const limit = dashboardKey ? 65_536 : 2048;
        if (typeof request.value !== "string" || request.value.length > limit) {
          throw new WriteCommandError("INVALID_REQUEST", "Config value is invalid");
        }
        return ["config", "set", key, request.value, "--json"];
      }
      return ["config", "set", key, assertDeliveryConfigValue(request.value), "--json"];
    }
    case "delivery": {
      const id = assertIssueId(request.id);
      if (request.evidence.length === 0 || request.evidence.length > LIMITS.text) {
        throw new WriteCommandError("INVALID_REQUEST", "Delivery evidence is invalid");
      }
      const expectedAssignee = request.expectedAssignee.trim();
      if (!AGENT_ID.test(expectedAssignee)) {
        throw new WriteCommandError("INVALID_REQUEST", "Expected assignee is not a valid agent id");
      }
      return [
        "update",
        id,
        "--set-metadata",
        `${DELIVERY_EVIDENCE_METADATA_KEY}=${request.evidence}`,
        "--if-assignee",
        expectedAssignee,
        "--if-status",
        assertWritableStatus(request.expectedStatus),
        ...(request.status ? ["--status", assertWritableStatus(request.status)] : []),
        ...(request.auditNote !== undefined
          ? (() => {
              assertText(request.auditNote, "auditNote");
              return ["--append-notes", request.auditNote];
            })()
          : []),
        "--json",
      ];
    }
    case "delivery_setup": {
      const allowed = new Set<string>([...DELIVERY_POLICY_KEY_LIST, "status.custom"]);
      const entries = Object.entries(request.values);
      if (!entries.length || entries.length > allowed.size) {
        throw new WriteCommandError("INVALID_REQUEST", "Delivery setup phase is empty or too large");
      }
      const args = ["config", "set-many"];
      for (const [key, raw] of entries) {
        if (!allowed.has(key)) {
          throw new WriteCommandError("INVALID_REQUEST", `Delivery setup key is not allowed: ${key}`);
        }
        const value = key === "status.custom"
          ? assertStatusConfigValue(raw)
          : assertDeliveryConfigValue(raw);
        args.push(`${key}=${value}`);
      }
      args.push("--json");
      return args;
    }
    case "delete": {
      const id = assertIssueId(request.id);
      if (request.confirmation !== id) {
        throw new WriteCommandError("CONFIRMATION_REQUIRED", "Confirmation must repeat the issue id");
      }
      return ["delete", id, "--force", "--json"];
    }
    case "boardCreate": {
      const key = assertBoardKey(request.key);
      const title = assertBoardTitle(request.title);
      const marker = {
        openclawFactory: {
          kind: "board",
          schemaVersion: 1,
          board: {
            key,
            ...(request.icon !== undefined
              ? { icon: assertBoardAppearance(request.icon, "icon") }
              : {}),
            ...(request.color !== undefined
              ? { color: assertBoardAppearance(request.color, "color") }
              : {}),
          },
        },
      };
      return [
        "create",
        "--title",
        title,
        "--type",
        "epic",
        "--metadata",
        JSON.stringify(marker),
        "--labels",
        "openclaw:board",
        "--json",
      ];
    }
    case "boardUpdate": {
      const id = assertIssueId(request.id);
      const key = assertBoardKey(request.key);
      const args = ["update", id];
      if (request.title !== undefined) args.push("--title", assertBoardTitle(request.title));
      const marker = {
        kind: "board",
        schemaVersion: 1,
        board: {
          key,
          ...(request.icon !== undefined
            ? { icon: assertBoardAppearance(request.icon, "icon") }
            : {}),
          ...(request.color !== undefined
            ? { color: assertBoardAppearance(request.color, "color") }
            : {}),
        },
      };
      // A board marker is an object. bd's --set-metadata updates that top-level
      // key; it must receive one JSON object, not dotted literal keys that would
      // become unrelated metadata entries.
      args.push("--set-metadata", `${request.marker}=${JSON.stringify(marker)}`, "--json");
      return args;
    }
    case "boardDelete":
      return ["delete", assertIssueId(request.id), "--force", "--json"];
  }
}

/** Flags that must never appear in a composed command. */
export const FORBIDDEN_FLAGS = ["--cascade", "--global", "--db", "--database"] as const;

export function assertNoForbiddenFlags(args: readonly string[]): void {
  for (const flag of FORBIDDEN_FLAGS) {
    if (args.includes(flag)) {
      throw new WriteCommandError("INVALID_REQUEST", `Refusing to run ${flag}`);
    }
  }
}

/** Minimal execution shape; the runner owns spawning and limits. */
export interface WriteExecution {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface WriteOutcome {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly code?: string;
  readonly message?: string;
}

/**
 * Exit 13 is bd's guard mismatch: the store moved under the caller, nothing was
 * written. Everything else nonzero is a command failure, never a silent success.
 */
export function decodeWriteOutcome(execution: WriteExecution): WriteOutcome {
  const stderr = execution.stderr.trim();
  if (execution.exitCode === 13) {
    return {
      ok: false,
      code: "conflict",
      message: stderr || "The issue changed while the request was in flight",
    };
  }
  if (execution.exitCode !== 0) {
    // bd refuses to steal another actor's live claim; that is a conflict a person
    // must resolve with bd reclaim, not a transient failure to retry.
    if (/claim/i.test(stderr)) {
      return {
        ok: false,
        code: "claim_held",
        message: stderr || "The issue is claimed by another actor",
      };
    }
    return {
      ok: false,
      code: "command_failed",
      message: stderr || `bd exited with code ${execution.exitCode}`,
    };
  }
  const stdout = execution.stdout.trim();
  if (!stdout) return { ok: true };
  try {
    return { ok: true, value: JSON.parse(stdout) };
  } catch {
    return { ok: false, code: "invalid_output", message: "bd returned malformed JSON" };
  }
}
