import { RouteOwner, Routing, type RouteAuthority } from "../provider/RouteAdmission.ts";
import * as Schema from "effect/Schema";
import {
  makeRun,
  makeMessage,
  runEvent,
  messageUpdatedEvent,
  switchReceipt,
} from "../../testkit/PersistenceFixtures.ts";
import { decideBoundary, decideTarget } from "./IdleRoutePolicy.ts";
import { vi } from "vite-plus/test";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  EventId,
  RunId,
  OrchestrationV2Command,
  routeTargets,
  MessageId,
  CommandId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const decodeCommand = Schema.decodeSync(OrchestrationV2Command);
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
// Holds model-selection planning until both racing commands have read no receipt.
let capabilityGate: Effect.Effect<void> | undefined;
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => (capabilityGate ?? Effect.void).pipe(Effect.as(CodexProviderCapabilities)),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata controls"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "receipt-race" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

it.effect("persists a same-model pin, rejects agent opt-in and leaves a held draft unsent", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:routing");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("routing:create"),
      threadId,
      projectId: ProjectId.make("project:receipt-race"),
      title: "Routing",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const read = orchestrator.getThreadProjection(threadId);
    assert.isUndefined((yield* read).thread.roleRouting);
    yield* orchestrator.dispatch({
      type: "thread.model-selection.set",
      modelSelection,
      threadId,
      commandId: CommandId.make("routing:pin"),
    });
    const pin = (yield* read).thread.roleRouting;
    assert.equal(pin?.pin, "manual");
    const enable = yield* Effect.exit(
      orchestrator.dispatch({
        type: "thread.role-routing.set",
        commandId: CommandId.make("routing:enable"),
        threadId,
        enabled: true,
        role: "implementation",
        clearManualPin: true,
        expectedRevision: 1,
      }),
    );
    assert.isTrue(Exit.isFailure(enable));
    const send = yield* Effect.exit(
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("routing:send"),
        threadId,
        autoRouteRevision: 1,
        messageId: MessageId.make("draft"),
        createdBy: "user",
        creationSource: "web",
        text: "Draft",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      }),
    );
    assert.isTrue(Exit.isFailure(send));
    const held = yield* read;
    assert.deepEqual(held.thread.roleRouting, pin);
    assert.isEmpty(held.runs);
    assert.isEmpty(held.messages);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { outcome: "failed", reason: "start_failed" },
  { outcome: "delivery_uncertain", reason: "delivery_uncertain" },
  { outcome: "committed", reason: "best_eligible" },
] as const)(
  "holds a $outcome switch and reconciles only terminal failures on fresh owner consent",
  (result) => {
    const denied = Effect.fail("provider_unavailable" as const);
    let consents = 0;
    const authority: RouteAuthority = {
      bridge: { collect: denied, compareAndSwap: () => denied },
      authorize: () => denied,
      catalog: () => denied,
      current: () => denied,
      reserve: () => denied,
      replay: () => denied,
      outbound: () => denied,
      consent: () =>
        Effect.sync(() => {
          consents++;
          return "00000000-0000-4000-8000-000000000000";
        }),
    };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:consent");
      const selected = {
        instanceId,
        model: "gpt-6.3-astra",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("consent:create"),
        threadId,
        projectId: ProjectId.make("project:receipt-race"),
        title: "Consent",
        modelSelection: selected,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const asOwner = Effect.provideService(RouteOwner, {
        sessionId: AuthSessionId.make("owner"),
        subject: "owner",
        method: "browser-session-cookie",
        scopes: ["providers:manage", "orchestration:operate"],
      });
      const change = (id: string, expectedRevision: number | undefined, enabled: boolean) =>
        orchestrator
          .dispatch(
            decodeCommand({
              type: "thread.role-routing.set",
              threadId,
              commandId: CommandId.make(id),
              ...(expectedRevision === undefined ? {} : { expectedRevision }),
              enabled,
              role: "implementation",
            }),
          )
          .pipe(asOwner);
      yield* change("consent:1", 0, true);
      const replay = yield* change("consent:1", 0, true);
      assert.equal(replay.replayed, true);
      assert.equal(consents, 1);
      const read = orchestrator.getThreadProjection(threadId);
      assert.equal((yield* read).thread.roleRouting?.enabled, true);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(change("consent:stale", 0, true))));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(change("consent:missing", undefined, true))));
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const { thread } = yield* read;
      const run = makeRun(threadId, RunId.make("ordinary"), thread.createdAt);
      yield* store.apply(runEvent("run", "run.created", run));
      yield* store.apply(
        messageUpdatedEvent(
          "message",
          makeMessage(threadId, run.userMessageId, thread.createdAt, {
            role: "user",
            runId: run.id,
          }),
        ),
      );
      const unresolved = { ...switchReceipt, ...result };
      yield* store.apply({
        type: "thread.metadata-updated",
        id: EventId.make("failure"),
        threadId,
        occurredAt: thread.createdAt,
        payload: { ...thread, roleRouting: { ...thread.roleRouting!, receipts: [unresolved] } },
      });
      const draft = {
        type: "message.dispatch",
        commandId: CommandId.make("held"),
        threadId,
        messageId: MessageId.make("draft"),
        text: "Continue",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
        autoRouteRevision: 1,
      } as const;
      const failure = yield* orchestrator.dispatch(draft).pipe(asOwner, Effect.flip);
      assert.equal(failure._tag, "OrchestratorDispatchError");
      if (failure._tag === "OrchestratorDispatchError")
        assert.equal(failure.cause, "provider_unavailable");
      assert.equal(decideBoundary(yield* read, draft).kind, "hold");
      yield* change("consent:2", 1, true);
      assert.equal(decideBoundary(yield* read, { ...draft, autoRouteRevision: 2 }).kind, "hold");
      yield* change("consent:3", 0, false);
      const state = (yield* read).thread.roleRouting;
      assert.equal(state?.enabled, false);
      assert.equal(state?.revision, 3);
      assert.isUndefined(state?.consentRef);
      yield* change("consent:4", 3, true);
      const fresh = yield* read;
      const retry = { ...draft, autoRouteRevision: 4 };
      const boundary = decideBoundary(fresh, retry);
      assert.equal(
        decideBoundary({ ...fresh, runs: [{ ...run, status: "running" }] }, retry).kind,
        "hold",
      );
      if (result.outcome === "committed") {
        assert.equal(boundary.kind, "hold");
        assert.deepEqual(fresh.thread.roleRouting?.receipts, [unresolved]);
      } else {
        assert.deepEqual(fresh.thread.roleRouting?.receipts, [
          { ...unresolved, reconciledAtRevision: 4 },
        ]);
        if (boundary.kind !== "evaluate") throw new Error("expected a fresh boundary");
        const decision = decideTarget({
          ...boundary,
          target: routeTargets[1],
          now: Date.parse(switchReceipt.at),
          generation: 4,
          policy: "v1",
          eligibility: "ineligible",
        });
        if (decision.kind !== "switch") throw new Error("expected a switch");
        const again = {
          ...decision.state,
          receipts: [{ ...unresolved, id: "new" }, ...decision.state.receipts],
        };
        assert.equal(
          decideBoundary(
            { ...fresh, thread: { ...fresh.thread, roleRouting: again } },
            { ...draft, autoRouteRevision: again.revision },
          ).kind,
          "hold",
        );
      }
      yield* change("consent:5", undefined, false);
      const disabled = (yield* read).thread.roleRouting;
      assert.equal(disabled?.enabled, false);
      assert.equal(disabled?.revision, 5);
      assert.equal(consents, 3);
    }).pipe(
      Effect.provide(
        layerTest.pipe(Layer.provide(Layer.succeed(Routing, { authority, choose: () => denied }))),
      ),
    );
  },
);

it.effect("a command id reused concurrently for two threads succeeds for only one", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadIds = [ThreadId.make("thread:race-a"), ThreadId.make("thread:race-b")];
    for (const threadId of threadIds) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: ProjectId.make("project:receipt-race"),
        title: threadId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }

    const arrived = yield* Ref.make(0);
    const bothArrived = yield* Deferred.make<void>();
    capabilityGate = Effect.gen(function* () {
      if ((yield* Ref.updateAndGet(arrived, (count) => count + 1)) === 2) {
        yield* Deferred.succeed(bothArrived, undefined);
      }
      yield* Deferred.await(bothArrived);
    });
    const setModel = (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("command:shared"),
        threadId,
        modelSelection: { ...modelSelection, model: "gpt-6" },
      });
    const exits = yield* Effect.forEach(threadIds, (threadId) => Effect.exit(setModel(threadId)), {
      concurrency: "unbounded",
    }).pipe(Effect.ensuring(Effect.sync(() => (capabilityGate = undefined))));

    const winner = exits.findIndex(Exit.isSuccess);
    const loser = exits.findIndex(Exit.isFailure);
    assert.isAtLeast(winner, 0);
    assert.isAtLeast(loser, 0);
    const winnerExit = exits[winner]!;
    const loserExit = exits[loser]!;
    assert.isTrue(Exit.isSuccess(winnerExit) && Exit.isFailure(loserExit));
    if (Exit.isFailure(loserExit)) {
      const error = Cause.findErrorOption(loserExit.cause);
      assert.isTrue(error._tag === "Some");
      if (error._tag === "Some") {
        assert.equal(error.value._tag, "OrchestratorCommandIdConflictError");
        if (error.value._tag === "OrchestratorCommandIdConflictError") {
          assert.equal(error.value.receiptThreadId, threadIds[winner]);
          assert.equal(error.value.commandThreadId, threadIds[loser]);
        }
      }
    }

    const models = yield* Effect.forEach(threadIds, (threadId) =>
      projections.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.modelSelection.model)),
    );
    assert.equal(models[winner], "gpt-6");
    assert.equal(models[loser], "gpt-5.1-codex");

    const noOpArrived = yield* Ref.make(0);
    const bothNoOpsArrived = yield* Deferred.make<void>();
    const getThreadRecords = projections.getThreadRecords;
    using _records = vi.spyOn(projections, "getThreadRecords").mockImplementation((...args) =>
      Effect.gen(function* () {
        if ((yield* Ref.updateAndGet(noOpArrived, (count) => count + 1)) === 2) {
          yield* Deferred.succeed(bothNoOpsArrived, undefined);
        }
        yield* Deferred.await(bothNoOpsArrived);
        return yield* getThreadRecords(...args);
      }),
    );
    const closeShare = (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.guest-share.close",
        commandId: CommandId.make("command:shared-noop"),
        threadId,
      });
    const noOpExits = yield* Effect.forEach(
      threadIds,
      (threadId) => Effect.exit(closeShare(threadId)),
      {
        concurrency: "unbounded",
      },
    );
    const noOpWinner = noOpExits.findIndex(Exit.isSuccess);
    const noOpLoser = noOpExits.findIndex(Exit.isFailure);
    assert.isAtLeast(noOpWinner, 0);
    assert.isAtLeast(noOpLoser, 0);
    const noOpFailure = noOpExits[noOpLoser]!;
    if (Exit.isFailure(noOpFailure)) {
      const error = Cause.findErrorOption(noOpFailure.cause);
      assert.isTrue(error._tag === "Some");
      if (error._tag === "Some") {
        assert.equal(error.value._tag, "OrchestratorCommandIdConflictError");
      }
    }
    const noOpReplay = yield* closeShare(threadIds[noOpWinner]!);
    const noOpSuccess = noOpExits[noOpWinner]!;
    if (Exit.isSuccess(noOpSuccess)) {
      assert.equal(noOpReplay.sequence, noOpSuccess.value.sequence);
      assert.deepEqual(noOpReplay.storedEvents, []);
    }

    // The winner's own thread still replays its receipt.
    const replay = yield* setModel(threadIds[winner]!);
    if (Exit.isSuccess(winnerExit)) {
      assert.equal(replay.sequence, winnerExit.value.sequence);
      assert.isAbove(replay.storedEvents.length, 0);
      assert.deepEqual(
        replay.storedEvents.map((stored) => stored.sequence),
        winnerExit.value.storedEvents.map((stored) => stored.sequence),
      );
    }
  }).pipe(Effect.provide(layerTest)),
);
