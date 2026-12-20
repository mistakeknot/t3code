import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { type RouteLab, type RoutePolicy, NonNegativeInt } from "@t3tools/contracts";
import { check, mergePrior, pick, type History, type PickerConfig } from "./RolePicker.ts";

const allowed = Schema.Literals(["allowed", "allowed_warning"]);
const fraction = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const points = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThan(100));
const extra = Schema.Struct({ status: Schema.Literal("rejected"), observedAt: NonNegativeInt });
const windows = Schema.Array(
  Schema.Struct({
    windowMinutes: Schema.Literals([10080, 300]),
    status: allowed,
    utilization: fraction,
    observedAt: NonNegativeInt,
    resetAt: NonNegativeInt,
  }),
);
const limit = Schema.NullOr(
  Schema.Struct({
    status: Schema.optional(allowed),
    utilization: Schema.optional(points),
    kind: Schema.optional(Schema.NonEmptyString),
    group: Schema.optional(Schema.NonEmptyString),
    percent: Schema.optional(points),
    percent_precise: Schema.optional(points),
    severity: Schema.optional(Schema.Literals(["normal", "warning", "critical"])),
  }),
);
const account = {
  identity: Schema.NonEmptyString,
  enabled: Schema.Literal(true),
  subscriptionType: Schema.NonEmptyString,
  provider: Schema.Literals(["codex", "claude"]),
  inFlight: NonNegativeInt,
  extraUsage: extra,
};
const primary = Schema.Struct({
  ...account,
  quota: Schema.Struct({ status: allowed, observedAt: NonNegativeInt, windows }),
  limits: Schema.optional(Schema.Array(limit)),
});
const alternate = Schema.Struct({
  ...account,
  status: Schema.Literal("ready"),
  observedAt: NonNegativeInt,
  limitWindows: windows,
  error: Schema.optional(Schema.Null),
  heldUntil: Schema.optional(Schema.Null),
  usageRestriction: Schema.optional(Schema.Null),
});
const neon = Schema.Struct({
  observedAt: NonNegativeInt,
  extraUsage: extra,
  state: Schema.Literal("available"),
  usage: Schema.Struct({
    state: Schema.Literal("ok"),
    dropped: Schema.Literal(0),
    windows: Schema.Array(
      Schema.Struct({
        window: Schema.Literals(["weekly", "5h"]),
        remaining: fraction,
        resets_at: Schema.String,
      }),
    ),
  }),
});
const floor = Schema.Struct({
  observedAt: NonNegativeInt,
  provider_floor_ok: Schema.Boolean,
  governor_ok: Schema.Boolean,
  governor_level: NonNegativeInt,
});
type Pool = { inventory: readonly string[]; accounts: readonly unknown[] } & (
  | { source: "limits" }
  | { source: "bb"; accepting: boolean; routing: Partial<Record<"codex" | "claude", boolean>> }
);
export interface Snapshot {
  generation: number;
  inventoryRef: string;
  expiresAt: number;
  prior: History;
  checks: Partial<Record<RouteLab, typeof floor.Type>>;
  pool?: Pool;
  neon?: unknown;
}
export interface QuotaBridge {
  // One authoritative, sanitized generation. BB is an explicit source choice, never a retry.
  readonly collect: Effect.Effect<Snapshot, "provider_unavailable">;
  readonly compareAndSwap: (
    expected: History,
    updates: History,
  ) => Effect.Effect<boolean, "provider_unavailable">;
}
function decimal(value: number) {
  const text = String(value);
  const fixed = text.includes("e")
    ? value.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 38 })
    : text;
  check(fixed.length <= 40 && Number(fixed) === value);
  return fixed;
}
function encode(value: unknown) {
  const encoded = JSON.stringify(value, (_, item: unknown) =>
    typeof item === "number"
      ? (JSON as JSON & { rawJSON: (text: string) => unknown }).rawJSON(decimal(item))
      : item,
  );
  check(Buffer.byteLength(encoded) <= 4 * 1024 * 1024);
  return encoded;
}
export function assemble(snapshot: Snapshot, now: number) {
  let expiresAt = snapshot.expiresAt;
  check(
    Number.isSafeInteger(snapshot.generation) &&
      snapshot.generation >= 0 &&
      snapshot.inventoryRef &&
      Number.isSafeInteger(expiresAt) &&
      expiresAt > now,
  );
  const fresh = (at: number) => {
    check(at <= now && now - at <= 900000);
    expiresAt = Math.min(expiresAt, at + 900000);
  };
  const reset = (at: number, duration: number) => {
    check(at > now && at - now <= duration * 60000);
    expiresAt = Math.min(expiresAt, at);
  };
  const labs = new Set<RouteLab>();
  function evidence(lab: RouteLab) {
    const history = snapshot.prior[lab];
    check(
      history &&
        Number.isSafeInteger(history.generation) &&
        history.generation >= 0 &&
        Number.isSafeInteger(history.observedAt) &&
        history.observedAt <= now &&
        typeof history.prior_hard_floor === "boolean" &&
        typeof history.five_supported === "boolean",
    );
    const checks = Schema.decodeUnknownSync(floor)(snapshot.checks[lab]);
    fresh(checks.observedAt);
    labs.add(lab);
    return {
      ...checks,
      prior_hard_floor: history.prior_hard_floor,
      five_supported: history.five_supported,
    };
  }
  const files = new Map<string, string>();
  const pool = snapshot.pool;
  if (pool) {
    const inventory = new Set(pool.inventory);
    check(inventory.size > 0 && inventory.size === pool.inventory.length);
    const rows = new Map<string, string>();
    const accounts = [];
    const checks: Partial<Record<RouteLab, ReturnType<typeof evidence>>> = {};
    const routing: Partial<Record<"claude" | "codex", true>> = {};
    if (pool.source === "bb") check(pool.accepting === true);
    else check(pool.source === "limits");
    for (const raw of pool.accounts) {
      const { identity, ...row } = Schema.decodeUnknownSync(
        pool.source === "limits" ? primary : alternate,
      )(raw, { onExcessProperty: "error" });
      check(identity.trim() && inventory.has(identity) && row.subscriptionType.trim());
      const encoded = encode(row);
      if (rows.has(identity)) {
        check(rows.get(identity) === encoded);
        continue;
      }
      rows.set(identity, encoded);
      const lab = row.provider === "claude" ? "anthropic" : "openai";
      const proof = (checks[lab] ??= evidence(lab));
      fresh(row.extraUsage.observedAt);
      if ("quota" in row) {
        fresh(row.quota.observedAt);
        check(row.provider === "claude" ? row.limits !== undefined : row.limits === undefined);
        for (const item of row.limits ?? []) {
          if (item === null) continue;
          if (
            item.kind !== undefined ||
            item.group !== undefined ||
            item.percent !== undefined ||
            item.percent_precise !== undefined ||
            item.severity !== undefined
          )
            check(
              item.kind?.trim() &&
                item.group?.trim() &&
                item.percent !== undefined &&
                item.severity,
            );
          else check(item.status || item.utilization !== undefined);
        }
      } else {
        check(pool.source === "bb" && pool.routing[row.provider] === true);
        routing[row.provider] = true;
        fresh(row.observedAt);
      }
      const list = "quota" in row ? row.quota.windows : row.limitWindows;
      const durations = new Set(list.map((w) => w.windowMinutes));
      check(
        durations.size === list.length &&
          durations.has(10080) &&
          (!proof.five_supported || durations.has(300)),
      );
      for (const window of list) {
        fresh(window.observedAt);
        reset(window.resetAt, window.windowMinutes);
      }
      accounts.push(row);
    }
    check(rows.size === inventory.size);
    for (const provider of ["claude", "codex"] as const) {
      const members = accounts.filter((a) => a.provider === provider);
      const lengths = new Set(
        members.map((a) => ("quota" in a ? a.quota.windows : a.limitWindows).length),
      );
      check(lengths.size <= 1);
    }
    files.set(
      pool.source === "limits" ? "--limits-file" : "--bb-pool-json",
      encode({
        accounts,
        evidence: checks,
        ...(pool.source === "bb" ? { accepting: true, routing } : {}),
      }),
    );
  }
  if (snapshot.neon !== undefined) {
    const data = Schema.decodeUnknownSync(neon)(snapshot.neon, { onExcessProperty: "error" });
    fresh(data.observedAt);
    fresh(data.extraUsage.observedAt);
    check(
      data.usage.windows.length === 2 &&
        new Set(data.usage.windows.map((w) => w.window)).size === 2,
    );
    for (const w of data.usage.windows) {
      check(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(w.resets_at));
      reset(Date.parse(w.resets_at), w.window === "weekly" ? 10080 : 300);
    }
    files.set("--neon-status-file", encode({ ...data, evidence: { google: evidence("google") } }));
  }
  check(files.size > 0 && expiresAt > now);
  return { files, labs: [...labs], expiresAt };
}

export const evaluate = Effect.fn("QuotaSnapshotAssembler.evaluate")(function* (
  bridge: QuotaBridge,
  config: PickerConfig,
  policy: RoutePolicy,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const snapshot = yield* bridge.collect;
      const now = yield* Clock.currentTimeMillis;
      const { files, labs, expiresAt } = yield* Effect.try({
        try: () => assemble(snapshot, now),
        catch: () => "provider_unavailable" as const,
      });
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-route-" });
      yield* fs.chmod(dir, 0o700);
      const args: string[] = [];
      for (const [flag, bytes] of files) {
        const path = dir + "/" + flag.slice(2);
        yield* fs.writeFileString(path + ".tmp", bytes, { mode: 0o600, flag: "wx" });
        yield* fs.rename(path + ".tmp", path);
        args.push(flag, path);
      }
      const receipt = yield* pick(config, policy, args, labs);
      if (receipt.reason === "invalid_input" || (yield* Clock.currentTimeMillis) >= expiresAt)
        return yield* Effect.fail("provider_unavailable");
      const updates = yield* Effect.try({
        try: () => {
          for (const lab of labs) {
            const checks = snapshot.checks[lab];
            const entry = receipt.headroom[lab];
            if (entry?.eligible) {
              check(checks?.provider_floor_ok && checks.governor_ok && checks.governor_level === 0);
              check(!snapshot.prior[lab]?.five_supported || entry.five_supported);
            }
          }
          return mergePrior(snapshot.prior, receipt);
        },
        catch: () => "provider_unavailable" as const,
      });
      const merged = yield* bridge.compareAndSwap(snapshot.prior, updates);
      if (!merged || !receipt.selected) return yield* Effect.fail("provider_unavailable");
      return {
        receipt,
        target: receipt.selected,
        generation: snapshot.generation,
        inventoryRef: snapshot.inventoryRef,
        bb: snapshot.pool?.source === "bb",
        expiresAt,
      };
    }),
  ).pipe(
    Effect.mapError((error) =>
      error === "picker_configuration"
        ? ("picker_configuration" as const)
        : ("provider_unavailable" as const),
    ),
  );
});
