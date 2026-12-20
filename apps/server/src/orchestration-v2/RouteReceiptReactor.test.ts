import { it, expect } from "vite-plus/test";
import { RunId, RunAttemptId, routeTargets, ThreadId, type RouteReceipt } from "@t3tools/contracts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { reconcileReceipts } from "./RouteReceiptReactor.ts";

it("reconciles the bound first attempt exactly once and stops on uncertain delivery", () => {
  const runId = RunId.make("send");
  const attemptId = RunAttemptId.make("attempt");
  const at = "2026-12-20T01:00:00Z";
  const receipt: RouteReceipt = {
    v: 1,
    id: "receipt",
    requestKey: "request",
    runId,
    at,
    kind: "switch",
    previous: routeTargets[0],
    next: routeTargets[1],
    admissionRef: "grant",
    handoff: "none",
    reason: "best_eligible",
    outcome: "committed",
    pick: {
      schema_version: 1,
      status: "selected",
      reason: "best_eligible",
      policy_sha256: "a".repeat(64),
      policy_verified: true,
      evaluated_at: at,
      role: "implementation",
      exclude_lab: "",
      claude_only: false,
      fallback: false,
      pace_band: "surplus",
      headroom: { google: { pace_band: "surplus", five_supported: true, eligible: true } },
    },
  };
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
