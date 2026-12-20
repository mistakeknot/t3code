// oxlint-disable-next-line effecttsgo/node-builtin-import -- Inspect the files synchronously during the fake process invocation.
import * as NodeFS from "node:fs";
import { quotaBridge } from "./RouteHistory.ts";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, expect } from "@effect/vitest";
import {
  AuthSessionId,
  MessageId,
  CommandId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  routeTargets,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { ProcessRunner, type ProcessRunInput } from "../processRunner.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { assemble, evaluate, type Snapshot } from "./QuotaSnapshotAssembler.ts";
import {
  exactSelection,
  admit,
  eligibility,
  Routing,
  routingLayer,
  type RouteAuthority,
} from "./RouteAdmission.ts";

const config = {
  binary: process.execPath,
  policy: process.execPath,
  hash: "34005a9998f2460186916f36ed11fbb5ca1bad1d882d907d1bfc979937d7581b",
};
const now = 1000000;
const fixture = (at: number) => {
  const extraUsage = { status: "rejected", observedAt: at };
  const checks = { provider_floor_ok: true, governor_level: 0, governor_ok: true, observedAt: at };
  const prior = { generation: 4, prior_hard_floor: true, five_supported: false, observedAt: at };
  const windows = [
    {
      windowMinutes: 10080,
      status: "allowed",
      observedAt: at,
      resetAt: at + 5000,
      utilization: 0.1,
    },
  ];
  const account = {
    identity: "private-row",
    provider: "codex",
    subscriptionType: "standard",
    enabled: true,
    inFlight: 0,
    extraUsage,
  };
  const row = { ...account, quota: { windows, status: "allowed", observedAt: at } };
  const neon = {
    state: "available",
    observedAt: at,
    extraUsage,
    usage: {
      state: "ok",
      dropped: 0,
      windows: ["weekly", "5h"].map((window) => ({
        window,
        remaining: 0.0000001,
        resets_at: DateTime.formatIso(DateTime.makeUnsafe(at + 5000)),
      })),
    },
  };
  const base = {
    generation: 5,
    inventoryRef: "private-inventory",
    expiresAt: at + 5000,
    checks: { openai: checks, google: checks, anthropic: checks },
    prior: { openai: prior, google: prior, anthropic: prior },
  };
  const pool = { source: "limits", inventory: [account.identity], accounts: [row, row] } as const;
  const bb = {
    source: "bb",
    inventory: [account.identity],
    accounts: [{ ...account, status: "ready", observedAt: at, limitWindows: windows }],
    accepting: true,
    routing: { codex: true },
  } as const;
  return { base, pool, bb, neon, row };
};
it("projects complete, deduplicated, anonymous pools and fixed-point Neon fractions", () => {
  const { base, pool, bb, neon, row } = fixture(now);
  const result = assemble({ ...base, pool, neon }, now);
  const limits = result.files.get("--limits-file")!;
  expect(limits).not.toContain("private");
  expect(JSON.parse(limits).accounts).toHaveLength(1);
  expect(result.files.get("--neon-status-file")).toContain('"remaining":0.0000001');
  expect(assemble({ ...base, pool: bb }, now).files.has("--bb-pool-json")).toBe(true);
  const invalid: Snapshot[] = [
    { ...base, pool, prior: {} },
    { ...base, pool, checks: {} },
    { ...base, neon: { ...neon, observedAt: 0 } },
    { ...base, pool: { ...bb, accepting: false } },
    { ...base, pool: { ...bb, routing: { codex: false } } },
    { ...base, pool: { ...pool, inventory: ["other"] } },
    { ...base, pool: { ...pool, accounts: [row, { ...row, inFlight: 2 }] } },
    ...[
      { identity: "" },
      { extraUsage: undefined },
      { extraUsage: { status: "rejected", observedAt: 0 } },
      { quota: { ...row.quota, status: "blocked" } },
      { provider: "claude", limits: [{ status: "allowed", utilization: 100 }] },
      {
        provider: "claude",
        limits: [
          {
            kind: "weekly_scoped",
            group: "model",
            percent: 12,
            severity: "normal",
            status: "locked",
          },
        ],
      },
    ].map((change) => ({ ...base, pool: { ...pool, accounts: [{ ...row, ...change }] } })),
  ];
  for (const snapshot of invalid) expect(() => assemble(snapshot, now)).toThrow();
});
const target = routeTargets[0];
const provider = (slug: string, high = true): ServerProvider => ({
  instanceId: ProviderInstanceId.make("balvedacodex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-20T00:00:00Z",
  slashCommands: [],
  skills: [],
  models: [
    {
      slug,
      name: slug,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            type: "select",
            label: "Reasoning",
            options: [{ id: high ? "high" : "medium", label: "Level" }],
          },
        ],
      },
    },
  ],
});
it("never substitutes a personal instance, catalog alias or missing effort", () => {
  const p = provider(target.model);
  expect(exactSelection(p, target)).toBeDefined();
  expect(
    exactSelection({ ...p, instanceId: ProviderInstanceId.make("codex") }, target),
  ).toBeUndefined();
  const neon = routeTargets[1];
  for (const [slug, high, allowed] of [
    [neon.model, true, true],
    [neon.model + "-high", true, false],
    [neon.model, false, false],
  ] as const) {
    const source = provider(slug, high);
    const match = exactSelection(
      {
        ...source,
        driver: ProviderDriverKind.make("antigravity"),
        instanceId: ProviderInstanceId.make("approved"),
        models: source.models.map((m) => ({
          ...m,
          capabilities: {
            optionDescriptors: m.capabilities!.optionDescriptors!.map((d) => ({
              ...d,
              id: "thought_level",
            })),
          },
        })),
      },
      neon,
    );
    expect(!!match).toBe(allowed);
  }
});
const output = (at: number, mode: string, google?: boolean) => {
  const hold = mode === "hold" || mode === "invalid";
  const body = {
    schema_version: 1,
    role: "implementation",
    exclude_lab: "",
    claude_only: false,
    policy_sha256: config.hash,
    policy_verified: true,
    evaluated_at: DateTime.formatIso(DateTime.makeUnsafe(at)),
    fallback: !hold,
    status: hold ? "hold" : "selected",
    reason: hold ? (mode === "hold" ? "no_eligible_provider" : "invalid_input") : "best_eligible",
    headroom: {
      ...(google === undefined
        ? {}
        : {
            google: {
              eligible: false,
              pace_band: "hard_floor",
              five_supported: true,
              weekly_pct: google ? "1/100000" : null,
              five_hour_pct: "1/100000",
            },
          }),
      openai: {
        pace_band: hold ? "hard_floor" : "surplus",
        weekly_pct: hold ? "5" : "90",
        five_hour_pct: null,
        eligible: !hold,
        five_supported: false,
      },
    },
    selected: hold ? null : { ...target, pace_band: "surplus" },
  };
  return {
    code: ChildProcessSpawner.ExitCode(hold ? 1 : mode === "bad" ? 3 : mode === "exit" ? 2 : 0),
    stdout: mode === "bad" ? "" : mode === "large" ? " ".repeat(65537) : JSON.stringify(body),
    stderr: mode === "stderr" ? " ".repeat(65537) : "",
    timedOut: mode === "timeout",
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
  };
};
it.effect(
  "publishes privately, checks one invocation, merges by generation and cleans every exit",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      for (const mode of [
        "selected",
        "hold",
        "invalid",
        "lost",
        "exit",
        "bad",
        "timeout",
        "large",
        "stderr",
      ]) {
        let path = "",
          attempts = 0,
          merges = 0;
        const { base, bb } = fixture(now);
        const result = yield* evaluate(
          {
            collect: Effect.succeed({ ...base, pool: bb }),
            compareAndSwap: (old, next) =>
              Effect.sync(() => {
                merges++;
                expect(old.openai?.generation).toBe(4);
                expect(next.openai?.generation).toBe(5);
                expect(next.google).toBeUndefined();
                return mode !== "lost";
              }),
          },
          config,
          { role: "implementation" },
        ).pipe(
          Effect.provideService(ProcessRunner, {
            run: (input: ProcessRunInput) =>
              Effect.sync(() => {
                attempts++;
                path = input.args[7]!;
                expect(input.args).toEqual([
                  "route",
                  "pick",
                  "--role",
                  "implementation",
                  "--policy",
                  config.policy,
                  "--bb-pool-json",
                  path,
                  "--json",
                ]);
                expect(input).toMatchObject({
                  timeout: 2000,
                  isolated: true,
                  cwd: "/",
                  maxOutputBytes: 65536,
                  env: { LANG: "C" },
                  stdin: "",
                });
                expect(NodeFS.statSync(path).mode & 0o777).toBe(0o600);
                expect(NodeFS.statSync(path).isFile()).toBe(true);
                expect(NodeFS.statSync(path.slice(0, path.lastIndexOf("/"))).mode & 0o777).toBe(
                  0o700,
                );
                expect(NodeFS.readFileSync(path, "utf8")).not.toContain("private");
                return output(now, mode);
              }),
          }),
          Effect.result,
        );
        expect(attempts).toBe(1);
        expect(NodeFS.existsSync(path.slice(0, path.lastIndexOf("/")))).toBe(false);
        expect(merges).toBe(["selected", "hold", "lost"].includes(mode) ? 1 : 0);
        expect(result._tag).toBe(mode === "selected" ? "Success" : "Failure");
        if (result._tag === "Success") {
          const grant = {
            valid: () => true,
            expiresAt: now + 5000,
            admissionRef: "00000000-0000-4000-8000-000000000000",
            release: Effect.void,
          };
          const selection = exactSelection(provider(target.model), target)!;
          const restrictions = {
            inventoryRef: base.inventoryRef,
            generation: 5,
            model: target.model,
            observedAt: now,
            allowed: true,
          };
          expect(admit(grant, result.success, selection, now)).toBe(false);
          expect(admit({ ...grant, restrictions }, result.success, selection, now)).toBe(true);
          for (const mismatch of [
            { allowed: false },
            { generation: 4 },
            { observedAt: 0 },
            { model: "other" },
            { inventoryRef: "other" },
          ])
            expect(
              admit(
                { ...grant, restrictions: { ...restrictions, ...mismatch } },
                result.success,
                selection,
                now,
              ),
            ).toBe(false);
          expect(eligibility(result.success, target, "unknown")).toBe("unknown");
          expect(eligibility(result.success, routeTargets[1], "confirmed_unavailable")).toBe(
            "unknown",
          );
        }
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect(
  "requires bootstrap, rejects a stale generation and persists absent labs across restart",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const { base, pool } = fixture(now);
      const open = quotaBridge(directory, Effect.succeed({ ...base, pool }));
      const bridge = yield* open;
      expect((yield* Effect.result(bridge.collect))._tag).toBe("Failure");
      yield* fs.writeFileString(directory + "/prior.json", JSON.stringify(base.prior), {
        mode: 0o600,
      });
      const first = (yield* bridge.collect).prior;
      const update = { openai: { ...base.prior.openai, generation: 5, five_supported: true } };
      expect(yield* bridge.compareAndSwap(first, update)).toBe(true);
      expect(yield* bridge.compareAndSwap(first, update)).toBe(false);
      const restarted = yield* open;
      expect((yield* restarted.collect).prior).toEqual({ ...base.prior, ...update });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("binds sanitized receipts without granting auto consent on launch", () =>
  Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis;
    const { base, pool, neon } = fixture(at);
    let fresh = false;
    const picker = () => output(at, "selected", fresh);
    const authority: RouteAuthority = {
      bridge: {
        collect: Effect.succeed({ ...base, pool, neon }),
        compareAndSwap: () => Effect.succeed(true),
      },
      authorize: () => Effect.succeed({ claudeOnly: false }),
      catalog: () => Effect.succeed(provider(target.model)),
      consent: () => Effect.fail("provider_unavailable"),
      current: () => Effect.succeed("available"),
      outbound: () => Effect.succeed(false),
      replay: () => Effect.fail("provider_unavailable"),
      reserve: () =>
        Effect.succeed({
          admissionRef: "00000000-0000-4000-8000-000000000000",
          expiresAt: at + 5000,
          quiescent: () => true,
          valid: () => true,
          release: Effect.void,
        }),
    };
    const router = yield* Routing.pipe(
      Effect.provide(
        routingLayer(config, authority).pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              NodeServices.layer,
              Layer.succeed(ProcessRunner, { run: () => Effect.sync(picker) }),
            ),
          ),
        ),
      ),
    );
    const route = yield* router!.choose({
      kind: "launch",
      commandId: CommandId.make("launch"),
      thread: idleThreadProjection(liveThreadShell(ThreadId.make("parent"))).thread,
      policy: { role: "implementation" },
      input: { task: "private-task" },
      sessionId: "private-session",
    });
    expect(route.decision).toBeUndefined();
    const receipt = route.receipt(RunId.make("run"), "none");
    expect(receipt.next).toEqual(target);
    expect(receipt.pick.policy_verified).toBe(true);
    expect(JSON.stringify(receipt)).not.toMatch(/private|weekly_pct|five_hour_pct|balvedacodex/);
    const thread = idleThreadProjection(liveThreadShell(ThreadId.make("owner"))).thread;
    const commandId = CommandId.make("send");
    const send = () =>
      router!.choose({
        kind: "send",
        policy: { role: "implementation" },
        commandId,
        session: {
          sessionId: AuthSessionId.make("owner"),
          subject: "owner",
          method: "browser-session-cookie",
          scopes: ["providers:manage", "orchestration:operate"],
        },
        thread: {
          ...thread,
          modelSelection: {
            instanceId: ProviderInstanceId.make("approved"),
            model: routeTargets[1].model,
            options: [{ id: "thought_level", value: "high" }],
          },
        },
        input: {
          type: "message.dispatch",
          threadId: thread.id,
          commandId,
          messageId: MessageId.make("draft"),
          autoRouteRevision: 1,
          createdBy: "user",
          creationSource: "web",
          text: "private-draft",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        },
        boundary: {
          kind: "evaluate",
          current: routeTargets[1],
          role: "implementation",
          completed: 2,
          boundary: RunId.make("completed"),
          state: {
            enabled: true,
            pin: "none",
            consentRef: "approved",
            revision: 1,
            receipts: [],
            lastSwitchOrdinal: 1,
            lastSwitchAt: DateTime.formatIso(DateTime.makeUnsafe(at - 60000)),
          },
        },
      });
    // The prior latch is true in both cases. Only the second receipt proves the current denial.
    expect((yield* Effect.result(send()))._tag).toBe("Failure");
    fresh = true;
    const switched = yield* send();
    expect(switched.decision?.kind).toBe("switch");
    const change = switched.receipt(RunId.make("next"), "full_thread_summary");
    expect(change.previous).toEqual(routeTargets[1]);
    expect(change.next).toEqual(target);
    expect(JSON.stringify(change)).not.toMatch(/private|weekly_pct|five_hour_pct|balvedacodex/);
  }),
);
