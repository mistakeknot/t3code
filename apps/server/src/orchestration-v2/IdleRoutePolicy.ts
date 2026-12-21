import {
  type RoleRouting,
  type RouteTarget,
  type RunId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2Command,
  routeTargets,
  type ModelSelection,
} from "@t3tools/contracts";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import { isActiveRun } from "./CommandPolicy.ts";
import { reviewRole } from "../provider/RolePicker.ts";

type Status = { readonly status: string };
type IdleRecords = Record<
  | "runs"
  | "attempts"
  | "nodes"
  | "providerTurns"
  | "providerSessions"
  | "providerThreads"
  | "turnItems"
  | "contextTransfers",
  readonly Status[]
> & {
  runtimeRequests: readonly (Status & { kind?: string })[];
  subagents: readonly (Status & {
    parked?: boolean | undefined;
    completionDelivery?: { state: string } | undefined;
  })[];
  contextHandoffs: readonly (Status & { delivery?: Status | undefined })[];
};
export function quiescent(p: IdleRecords) {
  const terminal = (item: Status) =>
    ["completed", "failed", "interrupted", "cancelled", "rolled_back", "superseded"].includes(
      item.status,
    );
  return (
    p.runs.every(terminal) &&
    p.attempts.every(terminal) &&
    p.nodes.every(terminal) &&
    p.providerTurns.every(terminal) &&
    p.runtimeRequests.every((r) => r.status !== "pending") &&
    p.subagents.every(
      (s) =>
        terminal(s) &&
        !s.parked &&
        (!s.completionDelivery ||
          ["acknowledged", "delivered", "disposed"].includes(s.completionDelivery.state)),
    ) &&
    p.providerSessions.every((s) => ["ready", "stopped"].includes(s.status)) &&
    p.providerThreads.every((t) =>
      ["idle", "archived", "closed", "not_loaded"].includes(t.status),
    ) &&
    p.turnItems.every((t) => terminal(t) || t.status === "idle") &&
    p.contextTransfers.every((t) => ["consumed", "superseded"].includes(t.status)) &&
    p.contextHandoffs.every((h) => h.status !== "pending" && h.delivery?.status !== "pending")
  );
}
export function recognized(selection: ModelSelection) {
  return routeTargets.find(
    (t) =>
      t.model === selection.model &&
      selection.options?.length === 1 &&
      selection.options[0]?.value === "high" &&
      selection.options[0].id === Object.keys(t.options)[0],
  );
}
export function manualPin(old?: RoleRouting): RoleRouting {
  return {
    ...old,
    enabled: false,
    pin: old?.pin === "mandated" ? "mandated" : "manual",
    revision: (old?.revision ?? 0) + 1,
    receipts: old?.receipts ?? [],
    candidate: undefined,
    consentRef: undefined,
  };
}
export function decideBoundary(
  p: OrchestrationV2ThreadProjection,
  c: Extract<OrchestrationV2Command, { type: "message.dispatch" }>,
) {
  if (c.autoRouteRevision === undefined) return { kind: "skip" } as const;
  const t = p.thread,
    state = t.roleRouting,
    latest = p.runs.at(-1),
    current = recognized(t.modelSelection);
  const messages = new Map(p.messages.map((m) => [m.id, m]));
  const ordinary = p.runs.filter((r) => {
    const message = messages.get(r.userMessageId);
    return (
      r.status === "completed" &&
      !r.manualContinuationOfRunId &&
      !r.restartContinuationOfRunId &&
      !r.usageLimitContinuationOfRunId &&
      !r.delegatedTaskId &&
      message?.createdBy === "user" &&
      message.role === "user" &&
      !message.scheduledTaskId &&
      !message.idleCompaction &&
      !message.notification &&
      !message.delegatedCompletion &&
      !message.senderThreadId &&
      !message.linkedSender &&
      !message.text.trimStart().startsWith("/")
    );
  });
  if (
    !state?.enabled ||
    state.receipts.some(
      (r) =>
        r.outcome === "committed" ||
        (r.outcome !== "started" && r.reconciledAtRevision === undefined),
    ) ||
    c.createdBy !== "user" ||
    ordinary.at(-1)?.id !== latest?.id ||
    p.messages.some((m) => m.streaming) ||
    !state.consentRef ||
    state.revision !== c.autoRouteRevision ||
    state.pin !== "none" ||
    !state.role ||
    reviewRole(state.role) ||
    !current ||
    t.guestShare ||
    t.linkOrigin ||
    t.delegatedFrom ||
    t.workflowRun ||
    t.lineage.parentThreadId ||
    t.handoff ||
    t.historyOrigin === "v1_import" ||
    c.dispatchMode.type !== "start_immediately" ||
    c.modelSelection !== undefined ||
    c.scheduledTaskId ||
    c.notification ||
    c.senderThreadId ||
    c.linkedSender ||
    c.guestMessageId ||
    c.idleCompaction ||
    c.freshContext ||
    c.explicitQueue ||
    c.delegatedCompletion ||
    c.restartContinuationOfRunId ||
    c.manualContinuationOfRunId ||
    c.usageLimitContinuationOfRunId ||
    c.usageLimitRecoveryRequestId ||
    c.steerFollowUpOfRunId ||
    c.sourcePlanRef ||
    c.text.trimStart().startsWith("/") ||
    (c.deliveryIntent && c.deliveryIntent !== "auto") ||
    !latest ||
    latest.status !== "completed" ||
    p.runs.some(isActiveRun) ||
    !quiescent(p) ||
    derivePendingBackgroundWork({
      ...p,
      latestRun: latest,
      activeProviderThreadId: t.activeProviderThreadId,
      pullRequests: t.pullRequests,
    }).length > 0
  )
    return { kind: "hold" } as const;
  return {
    kind: "evaluate",
    state:
      state.candidate?.lastBoundary === ordinary.at(-2)?.id
        ? state
        : { ...state, candidate: undefined },
    role: state.role,
    current,
    boundary: latest.id,
    completed: ordinary.length,
  } as const;
}
export type Eligibility = "eligible" | "ineligible" | "unknown";
export function decideTarget(input: {
  state: RoleRouting;
  current: RouteTarget;
  target: RouteTarget;
  now: number;
  completed: number;
  boundary: RunId;
  generation: number;
  policy: string;
  eligibility: Eligibility;
}) {
  const { state, current, target, now, completed, boundary, generation, policy, eligibility } =
    input;
  const hold = { kind: "hold" } as const;
  if (!state.enabled || state.pin !== "none" || !state.consentRef || eligibility === "unknown")
    return hold;
  const next = { ...state, revision: state.revision + 1, candidate: undefined };
  if (target.model === current.model)
    return eligibility === "eligible" ? ({ kind: "stay", state: next } as const) : hold;
  const prior = state.candidate;
  const repeated =
    prior?.target.model === target.model &&
    prior.policy === policy &&
    prior.lastBoundary !== boundary &&
    generation > prior.generation;
  const cooled =
    state.lastSwitchAt === undefined ||
    (now - Date.parse(state.lastSwitchAt) >= 1800000 &&
      state.lastSwitchOrdinal !== undefined &&
      completed - state.lastSwitchOrdinal >= 3);
  // A prior floor is a latch, not evidence. Only a fresh current-target determination can bypass cooldown.
  if (eligibility === "eligible" && (!repeated || !cooled))
    return {
      kind: "stay",
      state: { ...next, candidate: { target, lastBoundary: boundary, generation, policy } },
    } as const;
  return {
    kind: "switch",
    state: {
      ...next,
      lastSwitchAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      lastSwitchOrdinal: completed,
    },
  } as const;
}
