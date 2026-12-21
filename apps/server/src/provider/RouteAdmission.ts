import * as DateTime from "effect/DateTime";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import {
  type CommandId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestratorMcpDelegateTaskInput,
  type RouteLab,
  type RoutePolicy,
  RouteReceipt,
  RouteTarget,
  type ServerProvider,
  type ThreadId,
  type RunId,
} from "@t3tools/contracts";
import { evaluate, type QuotaBridge } from "./QuotaSnapshotAssembler.ts";
import { preference, reviewRole, validatePickerConfig, type PickerConfig } from "./RolePicker.ts";
import {
  decideTarget,
  type decideBoundary,
  type Eligibility,
} from "../orchestration-v2/IdleRoutePolicy.ts";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";

type Boundary = Extract<ReturnType<typeof decideBoundary>, { kind: "evaluate" }>;
type Advice = Effect.Success<ReturnType<typeof evaluate>>;
type SetRouting = Extract<OrchestrationV2Command, { type: "thread.role-routing.set" }>;
export type Intent = {
  commandId: CommandId;
  thread: OrchestrationV2AppThread;
  policy: RoutePolicy;
} & (
  | { kind: "launch"; sessionId: string; input: OrchestratorMcpDelegateTaskInput }
  | {
      kind: "send";
      session: AuthenticatedSession;
      input: Extract<OrchestrationV2Command, { type: "message.dispatch" }>;
      boundary: Boundary;
    }
);
type Proof = {
  allowed: boolean;
  generation: number;
  inventoryRef: string;
  model: string;
  observedAt: number;
};
export interface Grant {
  readonly admissionRef: string;
  readonly expiresAt: number;
  readonly restrictions?: Proof;
  // Synchronous lease validity, including native work exclusion. No I/O inside the SQL transaction.
  readonly valid: () => boolean;
  // A live adapter lease must exclude new native background work until release.
  readonly quiescent?: () => boolean;
  readonly release: Effect.Effect<void>;
}
type HostResult<A> = Effect.Effect<
  A,
  "provider_unavailable" | "picker_configuration" | "scanner_stop"
>;
const decodeReceipt = Schema.decodeUnknownSync(RouteReceipt);
export interface RouteAuthority {
  readonly bridge: QuotaBridge;
  readonly consent: (
    session: AuthenticatedSession,
    thread: OrchestrationV2AppThread,
    command: SetRouting,
  ) => HostResult<string>;
  // Independently enforce owner, purpose, pins, exclusion, history, holds, modes and consent scope.
  readonly authorize: (
    intent: Intent,
  ) => HostResult<{ producer?: RouteLab; namedModel?: string; claudeOnly: boolean }>;
  // Bind each lab to the host-approved instance independently of the live catalog row.
  readonly catalog: (
    intent: Intent,
    target: RouteTarget,
  ) => HostResult<{
    approvedInstanceId: ServerProvider["instanceId"];
    provider: ServerProvider;
  }>;
  readonly current: (
    intent: Intent,
    advice: Advice,
  ) => HostResult<"available" | "confirmed_unavailable" | "unknown">;
  // Durable reservation by command and canonical input. Reconcile lost replies before reuse.
  readonly reserve: (
    intent: Intent,
    advice: Advice,
    selection: ModelSelection,
  ) => HostResult<Grant>;
  readonly replay: (
    commandId: CommandId,
    parent: ThreadId,
    input: OrchestratorMcpDelegateTaskInput,
  ) => HostResult<{ taskId: import("@t3tools/contracts").NodeId; receipt: RouteReceipt }>;
  readonly outbound: (
    ref: string,
    runId: RunId,
    phase: "prepare" | "history" | "prompt",
    payload: unknown,
  ) => HostResult<boolean>;
}
export function exactSelection(
  provider: ServerProvider,
  target: RouteTarget,
  instanceId: ServerProvider["instanceId"],
): ModelSelection | undefined {
  const id = Object.keys(target.options)[0]!;
  const models = provider.models.filter((m) => m.slug === target.model);
  const descriptors = models[0]?.capabilities?.optionDescriptors?.filter((d) => d.id === id);
  const d = descriptors?.[0];
  if (
    !provider.enabled ||
    !provider.installed ||
    provider.availability === "unavailable" ||
    models[0]?.isCustom ||
    provider.status !== "ready" ||
    provider.auth.status !== "authenticated" ||
    provider.driver !== target.driverKind ||
    provider.instanceId !== instanceId ||
    models.length !== 1 ||
    descriptors?.length !== 1 ||
    d?.type !== "select" ||
    !d.options.some((o) => o.id === "high")
  )
    return undefined;
  return { instanceId: provider.instanceId, model: target.model, options: [{ id, value: "high" }] };
}
export function admit(grant: Grant, advice: Advice, selection: ModelSelection, now: number) {
  const proof = grant.restrictions;
  return (
    grant.valid() &&
    /^[a-f0-9-]{36}$/.test(grant.admissionRef) &&
    now < grant.expiresAt &&
    now < advice.expiresAt &&
    (!advice.bb ||
      (proof?.allowed === true &&
        proof.inventoryRef === advice.inventoryRef &&
        proof.generation === advice.generation &&
        proof.model === selection.model &&
        proof.observedAt <= now &&
        now - proof.observedAt < 900000))
  );
}
export function eligibility(
  advice: Advice,
  target: RouteTarget,
  status: "available" | "confirmed_unavailable" | "unknown",
): Eligibility {
  const h = advice.receipt.headroom[target.lab];
  // Stale observations fail assembly. Missing measurements or a retained floor alone cannot prove a denial.
  if (
    !h ||
    h.weekly_pct === null ||
    (h.five_supported && h.five_hour_pct === null) ||
    status === "unknown"
  )
    return "unknown";
  if (
    status === "confirmed_unavailable" ||
    !h.eligible ||
    preference(advice.receipt.role, target.model, h.pace_band) < 0
  )
    return "ineligible";
  return "eligible";
}
const unavailable = Effect.fail("provider_unavailable" as const);
function make(
  random: SecureRandom.SecureRandom["Service"],
  authority: RouteAuthority,
  advise: (policy: RoutePolicy) => HostResult<Advice>,
) {
  const choose = Effect.fn("RouteAdmission.choose")(function* (intent: Intent) {
    const auth = yield* authority.authorize(intent);
    const policy = intent.policy;
    if (
      (reviewRole(policy.role) && (!auth.producer || auth.producer !== policy.excludeLab)) ||
      (auth.claudeOnly && !policy.claudeOnly)
    )
      return yield* unavailable;
    const advice = yield* advise(policy);
    const now = yield* Clock.currentTimeMillis;
    const { pace_band: _, ...picked } = advice.target;
    if (auth.namedModel && auth.namedModel !== picked.model) return yield* unavailable;
    const { provider, approvedInstanceId } = yield* authority.catalog(intent, picked);
    const selected = exactSelection(provider, picked, approvedInstanceId);
    if (!selected) return yield* unavailable;
    const decision =
      intent.kind === "launch"
        ? undefined
        : decideTarget({
            ...intent.boundary,
            now,
            target: picked,
            generation: advice.generation,
            policy: advice.receipt.policy_sha256,
            eligibility: eligibility(
              advice,
              intent.boundary.current,
              yield* authority.current(intent, advice),
            ),
          });
    if (decision?.kind === "hold") return yield* unavailable;
    let selection = selected;
    if (intent.kind === "send" && decision?.kind === "stay") {
      const current = intent.boundary.current;
      const catalog = yield* authority.catalog(intent, current);
      const bound = exactSelection(catalog.provider, current, catalog.approvedInstanceId);
      if (!bound || bound.instanceId !== intent.thread.modelSelection.instanceId)
        return yield* unavailable;
      selection = bound;
    }
    const grant = yield* Effect.acquireRelease(
      authority.reserve(intent, advice, selection),
      (g) => g.release,
    );
    const valid = (time: number) =>
      (intent.kind === "launch" || grant.quiescent?.() === true) &&
      admit(grant, advice, selection, time);
    if (!valid(yield* Clock.currentTimeMillis)) return yield* unavailable;
    const id = yield* random.uuidV4().pipe(Effect.mapError(() => "provider_unavailable" as const));
    const requestKey = yield* random
      .uuidV4()
      .pipe(Effect.mapError(() => "provider_unavailable" as const));
    const receipt = (runId: RunId, handoff: RouteReceipt["handoff"]) =>
      decodeReceipt({
        v: 1,
        id,
        requestKey,
        at: DateTime.formatIso(DateTime.makeUnsafe(now)),
        runId,
        kind: intent.kind === "launch" ? "launch" : "switch",
        previous: intent.kind === "launch" ? null : intent.boundary.current,
        next: picked,
        pick: { ...advice.receipt, pace_band: advice.target.pace_band },
        admissionRef: grant.admissionRef,
        handoff,
        outcome: "committed",
        reason: "best_eligible",
      });
    return {
      commandId: intent.commandId,
      selection,
      valid,
      decision,
      receipt,
      receiptForTarget: picked,
      ref: grant.admissionRef,
    };
  });
  return { authority, choose };
}
export type Decision = Effect.Success<ReturnType<ReturnType<typeof make>["choose"]>>;
export class Routing extends Context.Reference<ReturnType<typeof make> | undefined>(
  "t3/roleRouting",
  { defaultValue: () => undefined },
) {}
export class RouteOwner extends Context.Reference<AuthenticatedSession | undefined>(
  "t3/routeOwner",
  { defaultValue: () => undefined },
) {}
export class RouteDecision extends Context.Reference<Decision | undefined>("t3/routeDecision", {
  defaultValue: () => undefined,
}) {}

// Install only at the host composition root. No client setting supplies paths or credentials.
export const routingLayer = (config: PickerConfig, authority: RouteAuthority) =>
  Layer.effect(
    Routing,
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux")
        return yield* Effect.fail("Unsupported native picker platform.");
      const random = yield* SecureRandom.SecureRandom;
      const trusted = yield* Effect.tryPromise({
        try: () => validatePickerConfig(config),
        catch: () =>
          "Picker requires an absolute native executable and a regular policy file without a final symlink.",
      });
      const services = yield* Effect.context<
        import("effect/FileSystem").FileSystem | import("../processRunner.ts").ProcessRunner
      >();
      return make(random, authority, (policy) =>
        evaluate(authority.bridge, trusted, policy).pipe(Effect.provide(services)),
      );
    }),
  );
