import type { OrchestrationV2ThreadProjection, RouteReceipt } from "@t3tools/contracts";

export function reconcileReceipts(projection: {
  thread: OrchestrationV2ThreadProjection["thread"];
  runs: readonly Pick<
    OrchestrationV2ThreadProjection["runs"][number],
    "id" | "status" | "routeAdmissionRef"
  >[];
  attempts: readonly Pick<
    OrchestrationV2ThreadProjection["attempts"][number],
    "id" | "runId" | "attemptOrdinal"
  >[];
  providerTurns: readonly Pick<
    OrchestrationV2ThreadProjection["providerTurns"][number],
    "runAttemptId" | "startedAt" | "status"
  >[];
  contextHandoffs: readonly Pick<
    OrchestrationV2ThreadProjection["contextHandoffs"][number],
    "targetRunId" | "status" | "delivery"
  >[];
}) {
  const state = projection.thread.roleRouting;
  if (!state) return;
  let changed = false;
  const receipts = state.receipts.map((receipt): RouteReceipt => {
    if (receipt.outcome !== "committed") return receipt;
    const run = projection.runs.find(
      (r) => r.id === receipt.runId && r.routeAdmissionRef === receipt.admissionRef,
    );
    if (!run) return receipt;
    const attempt = projection.attempts.find((a) => a.runId === run.id && a.attemptOrdinal === 1);
    const turn = attempt && projection.providerTurns.find((t) => t.runAttemptId === attempt.id);
    const handoffs = projection.contextHandoffs.filter(
      (h) => h.targetRunId === run.id && h.status !== "superseded",
    );
    const delivered =
      receipt.handoff === "none" ||
      (handoffs.length > 0 && handoffs.every((h) => h.delivery && h.delivery.status !== "pending"));
    if (
      turn &&
      turn.startedAt !== null &&
      delivered &&
      ["running", "completed"].includes(turn.status)
    ) {
      changed = true;
      return { ...receipt, outcome: "started" };
    }
    if (["failed", "interrupted", "cancelled", "rolled_back", "completed"].includes(run.status)) {
      changed = true;
      return !turn && handoffs.every((h) => !h.delivery || h.delivery.status === "pending")
        ? { ...receipt, outcome: "failed", reason: "start_failed" }
        : { ...receipt, outcome: "delivery_uncertain", reason: "delivery_uncertain" };
    }
    return receipt;
  });
  return changed ? { ...projection.thread, roleRouting: { ...state, receipts } } : undefined;
}
