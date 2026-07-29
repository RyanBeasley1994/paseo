import { describe, expect, test } from "vitest";

import {
  DEFAULT_ACP_PERMISSION_POLICY,
  findAllowAlwaysPermissionOption,
  findAllowOncePermissionOption,
  isDenyPermissionOption,
  resolveACPPermissionPolicyDecision,
  sanitizeACPPermissionOptions,
  type ACPPermissionOptionLike,
} from "./acp-permission-policy.js";

// Cursor reports standard ACP kinds with human labels in `name`.
const CURSOR_OPTIONS: ACPPermissionOptionLike[] = [
  { optionId: "proceed_once", name: "Yes", kind: "allow_once" },
  { optionId: "proceed_always", name: "Yes, and don't ask again", kind: "allow_always" },
  { optionId: "cancel", name: "No, tell Cursor what to do differently", kind: "reject_once" },
];

// Generic ACP agents may only offer a single-use approval.
const ONCE_ONLY_OPTIONS: ACPPermissionOptionLike[] = [
  { optionId: "opt-allow", name: "Allow", kind: "allow_once" },
  { optionId: "opt-reject", name: "Reject", kind: "reject_once" },
];

describe("acp permission policy defaults", () => {
  test("default policy is ask", () => {
    expect(DEFAULT_ACP_PERMISSION_POLICY).toBe("ask");
  });

  test("ask never auto-selects an option", () => {
    expect(resolveACPPermissionPolicyDecision("ask", CURSOR_OPTIONS)).toEqual({ outcome: "ask" });
  });
});

describe("allow-once selection", () => {
  test("selects the allow_once option by kind", () => {
    expect(resolveACPPermissionPolicyDecision("allow-once", CURSOR_OPTIONS)).toEqual({
      outcome: "selected",
      option: CURSOR_OPTIONS[0],
    });
  });

  test("matches text when kinds are non-standard", () => {
    const options: ACPPermissionOptionLike[] = [
      { optionId: "a", kind: "custom", title: "Approve once" },
      { optionId: "b", kind: "custom", title: "Deny" },
    ];
    expect(findAllowOncePermissionOption(options)?.optionId).toBe("a");
  });

  test("falls back to a plain allow label", () => {
    const options: ACPPermissionOptionLike[] = [
      { optionId: "no", label: "Reject" },
      { optionId: "yes", label: "Allow this command" },
    ];
    expect(findAllowOncePermissionOption(options)?.optionId).toBe("yes");
  });

  test("returns ask when the agent offers no allow option", () => {
    const options: ACPPermissionOptionLike[] = [
      { optionId: "reject", name: "Reject", kind: "reject_once" },
      { optionId: "cancel", name: "Cancel", kind: "reject_always" },
    ];
    expect(resolveACPPermissionPolicyDecision("allow-once", options)).toEqual({ outcome: "ask" });
  });
});

describe("allow-always selection", () => {
  test("prefers the persistent option over the one-time option", () => {
    expect(resolveACPPermissionPolicyDecision("allow-always", CURSOR_OPTIONS)).toEqual({
      outcome: "selected",
      option: CURSOR_OPTIONS[1],
    });
  });

  test("matches session-wide kinds that are not allow_always", () => {
    const options: ACPPermissionOptionLike[] = [
      { optionId: "once", kind: "allow_once", name: "Allow" },
      { optionId: "session", kind: "allow_session", name: "Allow for this session" },
    ];
    expect(findAllowAlwaysPermissionOption(options)?.optionId).toBe("session");
  });

  test("matches remember-style labels", () => {
    const options: ACPPermissionOptionLike[] = [
      { optionId: "once", kind: "custom", name: "Approve" },
      { optionId: "remember", kind: "custom", name: "Approve and remember my choice" },
    ];
    expect(findAllowAlwaysPermissionOption(options)?.optionId).toBe("remember");
  });

  test("falls back to the one-time allow option", () => {
    expect(resolveACPPermissionPolicyDecision("allow-always", ONCE_ONLY_OPTIONS)).toEqual({
      outcome: "selected",
      option: ONCE_ONLY_OPTIONS[0],
    });
  });

  test("returns ask when nothing allows", () => {
    expect(resolveACPPermissionPolicyDecision("allow-always", [])).toEqual({ outcome: "ask" });
  });
});

describe("deny handling", () => {
  test("selects a one-time rejection option", () => {
    expect(resolveACPPermissionPolicyDecision("deny", CURSOR_OPTIONS)).toEqual({
      outcome: "selected",
      option: CURSOR_OPTIONS[2],
    });
  });

  test("cancels when the agent offers no rejection option", () => {
    const options: ACPPermissionOptionLike[] = [
      { optionId: "yes", kind: "allow_once", name: "Allow" },
    ];
    expect(resolveACPPermissionPolicyDecision("deny", options)).toEqual({ outcome: "cancelled" });
  });
});

describe("deny options are never auto-approved", () => {
  test.each([
    { optionId: "d1", kind: "reject_once", name: "Deny" },
    { optionId: "d2", kind: "custom", name: "Reject" },
    { optionId: "d3", kind: "custom", name: "Cancel" },
    { optionId: "d4", kind: "custom", name: "Abort" },
    { optionId: "d5", kind: "custom", name: "Disallow this command" },
    // "Don't allow" contains "allow" — the deny guard must still exclude it.
    { optionId: "d6", kind: "custom", name: "Deny, don't allow this" },
  ] satisfies ACPPermissionOptionLike[])("never selects $optionId", (option) => {
    expect(isDenyPermissionOption(option)).toBe(true);
    expect(findAllowOncePermissionOption([option])).toBeNull();
    expect(findAllowAlwaysPermissionOption([option])).toBeNull();
    expect(resolveACPPermissionPolicyDecision("allow-once", [option])).toEqual({ outcome: "ask" });
    expect(resolveACPPermissionPolicyDecision("allow-always", [option])).toEqual({
      outcome: "ask",
    });
  });
});

describe("sanitizeACPPermissionOptions", () => {
  test("keeps identifiers and labels, drops descriptions", () => {
    expect(
      sanitizeACPPermissionOptions([
        {
          optionId: "proceed_once",
          kind: "allow_once",
          name: "Yes",
          description: "runs rm -rf /tmp/secret-path",
        },
      ]),
    ).toEqual([{ optionId: "proceed_once", kind: "allow_once", name: "yes" }]);
  });
});
