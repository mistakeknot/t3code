import {
  RouteBand,
  RouteCapacity,
  RouteTarget,
  PickerRole,
  RouteLab,
  type RoutePolicy,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- lstat must reject a final symlink before opening the policy.
import * as NodeFSP from "node:fs/promises";
import * as DateTime from "effect/DateTime";

import { ProcessRunner } from "../processRunner.ts";

export interface PickerConfig {
  readonly binary: string;
  readonly policy: string;
  readonly hash: string;
}
export async function validatePickerConfig(config: PickerConfig) {
  const { binary, policy, hash } = config;
  if (!policy.startsWith("/") || !(await NodeFSP.lstat(policy)).isFile())
    throw new Error("Policy must be an absolute regular file, never a symlink");
  if (
    !binary.startsWith("/") ||
    !(await NodeFSP.lstat(binary)).isFile() ||
    !/^([a-f0-9]{64})$/.test(hash)
  )
    throw new Error("Invalid picker configuration");
  const fd = await NodeFSP.open(binary, "r");
  try {
    const header = Buffer.alloc(4);
    await fd.read(header);
    if (header.toString("hex") !== "7f454c46") throw new Error("Native picker required");
  } finally {
    await fd.close();
  }
  return Object.freeze({ ...config });
}
function rational(value: string) {
  if (!/^(0|[1-9]\d*)(\/[1-9]\d*)?$/.test(value) || value.length > 128) return false;
  const [n, d = "1"] = value.split("/");
  let a = BigInt(n!),
    b = BigInt(d);
  if (a > 100n * b || (d === "1" && value.includes("/"))) return false;
  while (b !== 0n) [a, b] = [b, a % b];
  return a === 1n;
}
const pct = Schema.NullOr(Schema.String.check(Schema.makeFilter(rational)));
const entry = Schema.optional(
  Schema.Struct({ ...RouteCapacity.fields, weekly_pct: pct, five_hour_pct: pct }),
);
const wire = Schema.Struct({
  schema_version: Schema.Literal(1),
  status: Schema.Literals(["selected", "hold"]),
  reason: Schema.Literals(["best_eligible", "no_eligible_provider", "invalid_input"]),
  policy_sha256: Schema.String,
  policy_verified: Schema.Literal(true),
  role: PickerRole,
  exclude_lab: Schema.Union([RouteLab, Schema.Literal("")]),
  claude_only: Schema.Boolean,
  fallback: Schema.Boolean,
  evaluated_at: Schema.String,
  headroom: Schema.Struct({ openai: entry, anthropic: entry, google: entry }),
  selected: Schema.NullOr(
    Schema.Union(
      RouteTarget.members.map((target) =>
        Schema.Struct({ ...target.fields, pace_band: RouteBand }),
      ),
    ),
  ),
});
export type PickV1 = typeof wire.Type;
export interface Prior {
  generation: number;
  prior_hard_floor: boolean;
  five_supported: boolean;
  observedAt: number;
}
export type History = Partial<Record<RouteLab, Prior>>;
export function check(value: unknown): asserts value {
  if (!value) throw new Error("provider_unavailable");
}
export const reviewRole = (role: PickerRole) =>
  [
    "review",
    "independent_review",
    "cross-lab-review",
    "critical_security_gates",
    "critical_merge_gates",
  ].includes(role);
export function preference(role: PickerRole, model: string, band: typeof RouteBand.Type) {
  if (band === "hard_floor") return -1;
  const astra = "gpt-6.3-astra",
    neon = "gemini-4-neon",
    opus = "claude-opus-5-5",
    sonnet = "claude-sonnet-5-5",
    fable = "claude-fable-5-2";
  if (reviewRole(role)) return [opus, astra, neon].indexOf(model);
  switch (role) {
    case "implementation":
    case "research":
    case "routine-execution":
      return [neon, sonnet, ...(band === "surplus" ? [astra] : [])].indexOf(model);
    case "notion-direct-mcp":
      return [sonnet].indexOf(model);
    case "architecture":
      return [astra, fable].indexOf(model);
    case "fable":
      return band === "conserving" ? -1 : [fable].indexOf(model);
    default:
      return band === "conserving" ||
        (role === "security_contracts" && model === opus && band !== "surplus")
        ? -1
        : [opus, astra].indexOf(model);
  }
}
export function decodePick(
  stdout: string,
  code: number | null,
  request: RoutePolicy,
  hash: string,
  start: number,
  end: number,
  labs: readonly RouteLab[],
): PickV1 {
  check(Buffer.byteLength(stdout) <= 65536 && (code === 0 || code === 1));
  // Count JSON member names before and after parsing. Escaped spellings of the same key also collapse.
  const raw: unknown = JSON.parse(stdout);
  const keys = (text: string) => text.match(/"(?:[^"\\]|\\.)*"\s*:/g)?.length;
  check(keys(stdout) === keys(JSON.stringify(raw)));
  const p = Schema.decodeUnknownSync(wire)(raw, { onExcessProperty: "error" });
  const time = Date.parse(p.evaluated_at);
  check(
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(p.evaluated_at) &&
      time >= start &&
      time <= end &&
      DateTime.formatIso(DateTime.makeUnsafe(time)).slice(0, 19) === p.evaluated_at.slice(0, 19),
  );
  check(
    p.policy_sha256 === hash &&
      p.role === request.role &&
      p.exclude_lab === (request.excludeLab ?? "") &&
      p.claude_only === (request.claudeOnly ?? false) &&
      (!reviewRole(p.role) || p.exclude_lab !== ""),
  );
  for (const [lab, h] of Object.entries(p.headroom)) {
    check(
      h &&
        labs.some((l) => l === lab) &&
        (!h.eligible ||
          (h.pace_band !== "hard_floor" &&
            h.weekly_pct !== null &&
            (!h.five_supported || h.five_hour_pct !== null))),
    );
  }
  if (p.reason !== "invalid_input") check(labs.every((l) => p.headroom[l]));
  const s = p.selected;
  if (code === 1)
    check(p.status === "hold" && p.reason !== "best_eligible" && !p.fallback && s === null);
  else {
    check(
      p.status === "selected" &&
        p.reason === "best_eligible" &&
        s &&
        s.lab !== p.exclude_lab &&
        (!p.claude_only || s.lab === "anthropic"),
    );
    const h = p.headroom[s.lab],
      rank = preference(p.role, s.model, s.pace_band);
    check(h?.eligible && h.pace_band === s.pace_band && rank >= 0 && p.fallback === rank > 0);
  }
  return p;
}
export function mergePrior(prior: History, p: PickV1) {
  const updates: History = {};
  if (p.reason === "invalid_input") return updates;
  for (const lab of RouteLab.literals) {
    const h = p.headroom[lab];
    if (!h) continue;
    const old = prior[lab],
      observedAt = Date.parse(p.evaluated_at);
    check(old && old.observedAt <= observedAt);
    const recovered =
      p.status === "selected" && h.eligible && (!old.five_supported || h.five_supported);
    updates[lab] = {
      generation: old.generation + 1,
      observedAt,
      five_supported: old.five_supported || h.five_supported,
      prior_hard_floor: h.pace_band === "hard_floor" || (old.prior_hard_floor && !recovered),
    };
  }
  return updates;
}
export const pick = Effect.fn("RolePicker.pick")(function* (
  config: PickerConfig,
  request: RoutePolicy,
  files: readonly string[],
  labs: readonly RouteLab[],
) {
  const runner = yield* ProcessRunner;
  const start = yield* Clock.currentTimeMillis;
  const output = yield* runner
    .run({
      command: config.binary,
      args: [
        "route",
        "pick",
        "--role",
        request.role,
        ...(request.excludeLab ? ["--exclude-lab", request.excludeLab] : []),
        ...(request.claudeOnly ? ["--claude-only"] : []),
        "--policy",
        config.policy,
        ...files,
        "--json",
      ],
      isolated: true,
      cwd: "/",
      env: { LANG: "C" },
      stdin: "",
      timeout: 2000,
      maxOutputBytes: 65536,
      outputMode: "error",
    })
    .pipe(Effect.mapError(() => "provider_unavailable" as const));
  const end = yield* Clock.currentTimeMillis;
  if (
    output.timedOut ||
    output.stdoutInvalidUtf8 ||
    output.stderrInvalidUtf8 ||
    output.stdoutTruncated ||
    output.stderrTruncated ||
    Buffer.byteLength(output.stderr) > 65536 ||
    end - start > 2000
  )
    return yield* Effect.fail("provider_unavailable" as const);
  if (output.code === 3 && output.stdout === "")
    return yield* Effect.fail("picker_configuration" as const);
  return yield* Effect.try({
    try: () => decodePick(output.stdout, output.code, request, config.hash, start, end, labs),
    catch: () => "provider_unavailable" as const,
  });
});
