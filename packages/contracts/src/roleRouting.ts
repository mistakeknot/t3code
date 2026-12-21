import * as Schema from "effect/Schema";
import { RunId, NonNegativeInt } from "./baseSchemas.ts";

export const pickerRoles = [
  "implementation",
  "research",
  "routine-execution",
  "architecture",
  "review",
  "independent_review",
  "cross-lab-review",
  "critical_security_gates",
  "critical_merge_gates",
  "complex_judgment",
  "security_and_high_blast_radius",
  "security_contracts",
  "notion-direct-mcp",
  "fable",
] as const;
export const PickerRole = Schema.Literals(pickerRoles);
export type PickerRole = typeof PickerRole.Type;
export const RouteLab = Schema.Literals(["anthropic", "openai", "google"]);
export type RouteLab = typeof RouteLab.Type;
export const RoutePolicy = Schema.Struct({
  role: PickerRole,
  excludeLab: Schema.optional(RouteLab),
  claudeOnly: Schema.optional(Schema.Boolean),
});
export type RoutePolicy = typeof RoutePolicy.Type;
export const RouteBand = Schema.Literals(["surplus", "on_pace", "conserving", "hard_floor"]);
const high = Schema.Literal("high");
export const routeTargets = [
  {
    lab: "openai",
    provider: "codex",
    driverKind: "codex",
    model: "gpt-6.3-astra",
    options: { reasoningEffort: "high" },
  },
  {
    lab: "google",
    provider: "google_neon",
    driverKind: "antigravity",
    model: "gemini-4-neon",
    options: { thought_level: "high" },
  },
  ...(["claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"] as const).map(
    (model) =>
      ({
        lab: "anthropic",
        provider: "claude",
        driverKind: "claudeAgent",
        model,
        options: { effort: "high" },
      }) as const,
  ),
] as const;
export const RouteTarget = Schema.Union([
  Schema.Struct({
    lab: Schema.Literal("openai"),
    provider: Schema.Literal("codex"),
    driverKind: Schema.Literal("codex"),
    model: Schema.Literal("gpt-6.3-astra"),
    options: Schema.Struct({ reasoningEffort: high }),
  }),
  Schema.Struct({
    lab: Schema.Literal("google"),
    provider: Schema.Literal("google_neon"),
    driverKind: Schema.Literal("antigravity"),
    model: Schema.Literal("gemini-4-neon"),
    options: Schema.Struct({ thought_level: high }),
  }),
  Schema.Struct({
    lab: Schema.Literal("anthropic"),
    provider: Schema.Literal("claude"),
    driverKind: Schema.Literal("claudeAgent"),
    model: Schema.Literals(["claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"]),
    options: Schema.Struct({ effort: high }),
  }),
]);
export type RouteTarget = typeof RouteTarget.Type;
export const RouteCapacity = Schema.Struct({
  pace_band: RouteBand,
  five_supported: Schema.Boolean,
  eligible: Schema.Boolean,
});
export const RouteReceipt = Schema.Struct({
  v: Schema.Literal(1),
  id: Schema.String,
  requestKey: Schema.String,
  at: Schema.String,
  runId: RunId,
  kind: Schema.Literals(["launch", "switch"]),
  previous: Schema.NullOr(RouteTarget),
  next: RouteTarget,
  pick: Schema.Struct({
    schema_version: Schema.Literal(1),
    status: Schema.Literal("selected"),
    reason: Schema.Literal("best_eligible"),
    policy_sha256: Schema.String,
    policy_verified: Schema.Literal(true),
    evaluated_at: Schema.String,
    role: PickerRole,
    exclude_lab: Schema.Union([RouteLab, Schema.Literal("")]),
    claude_only: Schema.Boolean,
    fallback: Schema.Boolean,
    pace_band: RouteBand,
    headroom: Schema.Struct({
      openai: Schema.optional(RouteCapacity),
      anthropic: Schema.optional(RouteCapacity),
      google: Schema.optional(RouteCapacity),
    }),
  }),
  admissionRef: Schema.String,
  handoff: Schema.Literals(["none", "full_thread_summary", "delta_since_target_last_seen"]),
  outcome: Schema.Literals(["committed", "started", "failed", "delivery_uncertain"]),
  reconciledAtRevision: Schema.optional(NonNegativeInt),
  reason: Schema.Literals(["best_eligible", "start_failed", "delivery_uncertain"]),
});
export type RouteReceipt = typeof RouteReceipt.Type;
export const RoleRouting = Schema.Struct({
  enabled: Schema.Boolean,
  role: Schema.optional(PickerRole),
  revision: NonNegativeInt,
  pin: Schema.Literals(["none", "manual", "mandated"]),
  consentRef: Schema.optional(Schema.String),
  lastSwitchAt: Schema.optional(Schema.String),
  lastSwitchOrdinal: Schema.optional(NonNegativeInt),
  candidate: Schema.optional(
    Schema.Struct({
      target: RouteTarget,
      lastBoundary: RunId,
      generation: NonNegativeInt,
      policy: Schema.String,
    }),
  ),
  receipts: Schema.Array(RouteReceipt),
});
export type RoleRouting = typeof RoleRouting.Type;
