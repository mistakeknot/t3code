import { it, expect } from "vite-plus/test";
import { RunId, routeTargets, type RoleRouting } from "@t3tools/contracts";
import { decideTarget, quiescent, manualPin } from "./IdleRoutePolicy.ts";
const now = Date.parse("2026-12-20T01:00:00Z");
const state: RoleRouting = {
  enabled: true,
  revision: 1,
  role: "implementation",
  pin: "none",
  consentRef: "approved",
  lastSwitchAt: "2026-12-20T00:59:00.000Z",
  lastSwitchOrdinal: 1,
  receipts: [],
};
it("requires positive quiescence for the entire thread", () => {
  const idle = {
    runs: [{ status: "completed" }],
    attempts: [],
    nodes: [],
    providerTurns: [],
    runtimeRequests: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    turnItems: [],
    contextTransfers: [],
    contextHandoffs: [],
  };
  expect(quiescent(idle)).toBe(true);
  for (const [key, status] of [
    ["runs", "waiting"],
    ["runs", "running"],
    ["runs", "queued"],
    ["attempts", "starting"],
    ["providerTurns", "running"],
    ["subagents", "working"],
    ["subagents", "waiting"],
    ["providerSessions", "running"],
    ["providerThreads", "active"],
    ["turnItems", "pending"],
    ["nodes", "running"],
    ["contextTransfers", "pending"],
  ] as const)
    expect(quiescent({ ...idle, [key]: [{ status }] })).toBe(false);
  for (const kind of ["approval", "user_input"])
    expect(quiescent({ ...idle, runtimeRequests: [{ kind, status: "pending" }] })).toBe(false);
});
it("holds unknown evidence and switches once on fresh ineligibility for all three peers", () => {
  for (const current of routeTargets.slice(0, 3))
    for (const target of routeTargets.slice(0, 3)) {
      if (current.lab === target.lab) continue;
      const input = {
        current,
        target,
        state,
        now,
        completed: 2,
        boundary: RunId.make("b"),
        generation: 3,
        policy: "v1",
        eligibility: "eligible" as const,
      };
      expect(decideTarget({ ...input, eligibility: "unknown" }).kind).toBe("hold");
      expect(decideTarget({ ...input, eligibility: "ineligible" }).kind).toBe("switch");
      expect(
        decideTarget({ ...input, state: manualPin(state), eligibility: "ineligible" }).kind,
      ).toBe("hold");
      const first = decideTarget(input);
      expect(first.kind).toBe("stay");
      if (first.kind !== "stay") throw new Error();
      const next = {
        ...input,
        state: first.state,
        boundary: RunId.make("c"),
        generation: 4,
        now: now + 29 * 60000,
        completed: 4,
      };
      expect(decideTarget(next).kind).toBe("switch");
      for (const change of [
        { now },
        { completed: 3 },
        { generation: 3 },
        { boundary: input.boundary },
        { policy: "v2" },
      ])
        expect(decideTarget({ ...next, ...change }).kind).toBe("stay");
    }
});
