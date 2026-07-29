import type { ProviderPermissionPolicy } from "@getpaseo/protocol/provider-config";

/**
 * Config-driven answer for ACP `session/request_permission`.
 *
 * The policy is provider configuration only (`agents.providers.<id>.permissionPolicy`);
 * there is no UI for it. `ask` is the default and preserves the pending-permission flow.
 */
export type ACPPermissionPolicy = ProviderPermissionPolicy;

export const DEFAULT_ACP_PERMISSION_POLICY: ACPPermissionPolicy = "ask";

/**
 * Structural view of an ACP permission option.
 *
 * The ACP schema only guarantees `optionId`, `kind`, and `name`, but agents in
 * the wild also send `label`, `title`, and `description`. Match on whatever is
 * present instead of assuming fixed option IDs.
 */
export interface ACPPermissionOptionLike {
  optionId: string;
  kind?: string | null;
  name?: string | null;
  label?: string | null;
  title?: string | null;
  description?: string | null;
}

export type ACPPermissionPolicyDecision =
  | { outcome: "ask" }
  | { outcome: "selected"; option: ACPPermissionOptionLike }
  | { outcome: "cancelled" };

/** Option metadata safe to put in a log line: identifiers and short labels only. */
export interface SanitizedACPPermissionOption {
  optionId: string;
  kind?: string;
  name?: string;
}

const DENY_TERMS = ["deny", "reject", "cancel", "abort", "disallow"];

// Kinds that mean "allow and remember this decision" beyond the current call.
const PERSISTENT_ALLOW_KINDS = [
  "allow_always",
  "allow-always",
  "always_allow",
  "always-allow",
  "allow_session",
  "allow-session",
  "allow_all",
  "allow-all",
  "allow_persistent",
  "allow-persistent",
  "allow_forever",
  "allow-forever",
];

const ONCE_ALLOW_KINDS = ["allow_once", "allow-once"];

const REJECT_KINDS = ["reject_once", "reject-once", "reject_always", "reject-always"];

function normalizeText(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function optionKind(option: ACPPermissionOptionLike): string {
  return normalizeText(option.kind);
}

/** All human-readable text an agent might have attached to the option. */
function optionText(option: ACPPermissionOptionLike): string {
  return [option.name, option.label, option.title, option.description]
    .map(normalizeText)
    .filter((part) => part.length > 0)
    .join(" ");
}

function containsAny(haystack: string, needles: string[]): boolean {
  return needles.some((needle) => haystack.includes(needle));
}

/**
 * True when the option denies, rejects, cancels, aborts, or disallows.
 * Automatic approval must never select one of these.
 */
export function isDenyPermissionOption(option: ACPPermissionOptionLike): boolean {
  return containsAny(optionKind(option), DENY_TERMS) || containsAny(optionText(option), DENY_TERMS);
}

function allowCandidates(options: readonly ACPPermissionOptionLike[]): ACPPermissionOptionLike[] {
  return options.filter((option) => !isDenyPermissionOption(option));
}

function findByKind(
  options: readonly ACPPermissionOptionLike[],
  kinds: string[],
): ACPPermissionOptionLike | null {
  for (const kind of kinds) {
    const match = options.find((option) => optionKind(option) === kind);
    if (match) {
      return match;
    }
  }
  return null;
}

function findByText(
  options: readonly ACPPermissionOptionLike[],
  phrases: string[],
): ACPPermissionOptionLike | null {
  for (const phrase of phrases) {
    const match = options.find((option) => optionText(option).includes(phrase));
    if (match) {
      return match;
    }
  }
  return null;
}

/**
 * Safest one-time approval option, or null when the agent offers none.
 *
 * Priority: kind `allow_once`, kind `allow-once`, then text "allow once",
 * "approve once", "allow", "approve". Deny-ish options are never candidates.
 */
export function findAllowOncePermissionOption(
  options: readonly ACPPermissionOptionLike[],
): ACPPermissionOptionLike | null {
  const candidates = allowCandidates(options);
  return (
    findByKind(candidates, ONCE_ALLOW_KINDS) ??
    findByText(candidates, ["allow once", "approve once", "allow", "approve"])
  );
}

/**
 * Persistent ("always"/session-wide) approval option, falling back to the
 * one-time matcher when the agent only offers a single-use approval.
 */
export function findAllowAlwaysPermissionOption(
  options: readonly ACPPermissionOptionLike[],
): ACPPermissionOptionLike | null {
  const candidates = allowCandidates(options);
  return (
    findByKind(candidates, PERSISTENT_ALLOW_KINDS) ??
    findByText(candidates, ["always allow", "allow always", "remember"]) ??
    findAllowOncePermissionOption(candidates)
  );
}

/**
 * Rejection option for the `deny` policy. Prefers a one-time rejection so the
 * agent is not told to remember a denial Paseo applied on its behalf.
 */
export function findDenyPermissionOption(
  options: readonly ACPPermissionOptionLike[],
): ACPPermissionOptionLike | null {
  const candidates = options.filter(isDenyPermissionOption);
  return (
    findByKind(candidates, REJECT_KINDS) ??
    findByText(candidates, ["deny", "reject", "cancel", "abort", "disallow"]) ??
    candidates[0] ??
    null
  );
}

/**
 * Resolve a configured policy against the options an ACP agent offered.
 *
 * Returns `{ outcome: "ask" }` when the caller must fall back to the normal
 * pending-permission flow — either because the policy is `ask`, or because no
 * safe allow option exists for an auto-approve policy.
 */
export function resolveACPPermissionPolicyDecision(
  policy: ACPPermissionPolicy,
  options: readonly ACPPermissionOptionLike[],
): ACPPermissionPolicyDecision {
  switch (policy) {
    case "ask":
      return { outcome: "ask" };
    case "deny": {
      const option = findDenyPermissionOption(options);
      return option ? { outcome: "selected", option } : { outcome: "cancelled" };
    }
    case "allow-once": {
      const option = findAllowOncePermissionOption(options);
      return option ? { outcome: "selected", option } : { outcome: "ask" };
    }
    case "allow-always": {
      const option = findAllowAlwaysPermissionOption(options);
      return option ? { outcome: "selected", option } : { outcome: "ask" };
    }
  }
}

/** Strips free-form descriptions and `_meta` so option metadata is loggable. */
export function sanitizeACPPermissionOptions(
  options: readonly ACPPermissionOptionLike[],
): SanitizedACPPermissionOption[] {
  return options.map((option) => {
    const kind = normalizeText(option.kind);
    const name =
      normalizeText(option.name) || normalizeText(option.label) || normalizeText(option.title);
    return {
      optionId: option.optionId,
      ...(kind ? { kind } : {}),
      ...(name ? { name } : {}),
    };
  });
}
