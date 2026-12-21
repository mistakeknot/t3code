import { it, expect } from "vite-plus/test";
import { RunAttemptId, ThreadId } from "@t3tools/contracts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { switchReceipt as receipt } from "../../testkit/PersistenceFixtures.ts";
import { reconcileReceipts } from "./RouteReceiptReactor.ts";

const { runId } = receipt;
const attemptId = RunAttemptId.make("attempt");

it("reconciles the bound first attempt exactly once and stops on uncertain delivery", () => {
  const { thread } = idleThreadProjection(liveThreadShell(ThreadId.make("owner")));
  const run = { id: runId, status: "running", routeAdmissionRef: "grant" } as const;
  const input = {
    thread: {
      ...thread,
      roleRouting: { enabled: true, revision: 1, pin: "none" as const, receipts: [receipt] },
    },
    runs: [run],
    attempts: [{ id: attemptId, runId, attemptOrdinal: 1 }],
    providerTurns: [
      { runAttemptId: attemptId, status: "running" as const, startedAt: thread.createdAt },
    ],
    contextHandoffs: [],
  };
  expect(reconcileReceipts({ ...input, attempts: [] })).toBeUndefined();
  expect(
    reconcileReceipts({ ...input, runs: [{ ...run, routeAdmissionRef: "other" }] }),
  ).toBeUndefined();
  const started = reconcileReceipts(input)!;
  expect(started.roleRouting?.receipts[0]?.outcome).toBe("started");
  expect(reconcileReceipts({ ...input, thread: started })).toBeUndefined();
  const failed = { ...input, runs: [{ ...run, status: "failed" as const }] };
  expect(
    reconcileReceipts({ ...failed, providerTurns: [] })?.roleRouting?.receipts[0]?.outcome,
  ).toBe("failed");
  const pending = {
    ...input.thread,
    roleRouting: {
      ...input.thread.roleRouting,
      receipts: [{ ...receipt, handoff: "full_thread_summary" as const }],
    },
  };
  expect(reconcileReceipts({ ...input, thread: pending })).toBeUndefined();
  expect(reconcileReceipts({ ...failed, thread: pending })?.roleRouting?.receipts[0]?.outcome).toBe(
    "delivery_uncertain",
  );
});
