import { describe, expect, it } from "vitest";

import type { DeliveryPolicy } from "./delivery-policy.ts";
import {
  lifecyclePolicyPromptFacts,
  lifecyclePolicyPromptSuffix,
  unavailableLifecyclePolicyPromptFacts,
} from "./lifecycle-policy-prompt.ts";

const policy: DeliveryPolicy = {
  schemaVersion: 2,
  integrationMode: "direct_merge",
  targetBranch: "main",
  review: { required: true, reviewer: "agent", independent: true, maxRounds: 5 },
  cleanup: { afterIntegration: "manual" },
  pullRequest: { merge: "manual", method: "merge" },
  integration: { execution: "linked_session_prompt", trigger: "automatic", handoff: "staged" },
};

describe("lifecycle policy prompt suffix", () => {
  it("renders staged, inline, review and verification branches from resolved requirements", () => {
    const staged = lifecyclePolicyPromptFacts({
      policy,
      revision: "v2:staged",
      requirements: {
        integration: true,
        verification: true,
        review: true,
        mode: "direct_merge",
      },
    });
    expect(lifecyclePolicyPromptSuffix(staged)).toContain("hand off from the observed `in_progress` state to `in_review`");
    expect(lifecyclePolicyPromptSuffix(staged)).toContain("current-HEAD `PROGRESS: CHECK:`");
    expect(lifecyclePolicyPromptSuffix(staged)).toContain("staged `ready_to_integrate` handoff");

    const inline = lifecyclePolicyPromptFacts({
      policy: { ...policy, review: { ...policy.review, required: false }, integration: { ...policy.integration, handoff: "inline" } },
      revision: "v2:inline",
      requirements: {
        integration: true,
        verification: false,
        review: false,
        mode: "pull_request",
      },
    });
    const text = lifecyclePolicyPromptSuffix(inline);
    expect(text).toContain("No implementation CHECK is required");
    expect(text).toContain("inline dispatch owns a dedicated integrator");
    expect(text).not.toContain("hand off from the observed `in_progress` state to `in_review`");
  });

  it("does not demand a Git HEAD or integration for none completion", () => {
    const facts = lifecyclePolicyPromptFacts({
      policy,
      revision: "v2:none",
      requirements: {
        integration: false,
        verification: true,
        review: false,
        mode: "none",
      },
    });
    const text = lifecyclePolicyPromptSuffix(facts);
    expect(text).toContain("Integration is not required");
    expect(text).toContain("PROGRESS: CHECK: task: OK");
    expect(text).toContain("There is no integration phase");
    expect(text).toContain("Do not demand a Git HEAD");
    expect(text).not.toContain("current source SHA");
  });

  it("fails closed when authoritative policy facts are unavailable", () => {
    const text = lifecyclePolicyPromptSuffix(unavailableLifecyclePolicyPromptFacts("policy is invalid"));
    expect(text).toContain("Live delivery policy is unavailable: policy is invalid");
    expect(text).toContain("Do not hand off, dispatch review or integration, or close");
  });
});
