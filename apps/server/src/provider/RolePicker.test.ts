import { it, expect } from "vite-plus/test";
import { RouteBand, routeTargets, pickerRoles } from "@t3tools/contracts";
import frozen from "../../testkit/fixtures/role-picker-627e8c27.json" with { type: "json" };
import {
  decodePick,
  mergePrior,
  preference,
  reviewRole,
  validatePickerConfig,
} from "./RolePicker.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- create an actual symlink and inspect the temporary files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

// intercore 627e8c27, PickReceipt v1
const at = "2026-12-20T00:00:00.123456789Z";
const now = Date.parse(at);
const hash = "34005a9998f2460186916f36ed11fbb5ca1bad1d882d907d1bfc979937d7581b";
const head = {
  eligible: true,
  pace_band: "surplus",
  five_supported: true,
  weekly_pct: "161/2",
  five_hour_pct: "80",
};
const selected = {
  schema_version: 1,
  status: "selected",
  reason: "best_eligible",
  policy_verified: true,
  policy_sha256: hash,
  role: "implementation",
  exclude_lab: "",
  claude_only: false,
  fallback: false,
  evaluated_at: at,
  headroom: { google: head },
  selected: {
    lab: "google",
    provider: "google_neon",
    model: "gemini-4-neon",
    driverKind: "antigravity",
    options: { thought_level: "high" },
    pace_band: "surplus",
  },
};
const hold = {
  ...selected,
  status: "hold",
  reason: "no_eligible_provider",
  selected: null,
  headroom: { google: { ...head, eligible: false, weekly_pct: null } },
};
const decode = (data: unknown, code: number | null = 0) =>
  decodePick(
    typeof data === "string" ? data : JSON.stringify(data),
    code,
    { role: "implementation" },
    hash,
    now,
    now,
    ["google"],
  );
it("verifies the R2 envelope before accepting a command", () => {
  expect(decode(JSON.stringify(selected) + "\n")).toEqual(selected);
  expect(decode(hold, 1)).toEqual(hold);
  for (const body of [
    hold,
    { ...selected, policy_verified: false },
    { ...selected, policy_verified: undefined },
    { ...selected, exclude_lab: null },
    { ...selected, role: "research" },
    { ...selected, evaluated_at: "2026-12-19T00:00:00Z" },
    { ...selected, selected: { ...selected.selected, provider: "google" } },
    { ...selected, headroom: { google: { ...head, weekly_pct: "2/4" } } },
    { ...selected, extra: true },
    JSON.stringify(selected).replace('"role":', '"role":"review","role":'),
  ])
    expect(() => decode(body)).toThrow();
  for (const code of [1, 2, 3, 4, null]) expect(() => decode(selected, code)).toThrow();
});
it("checks every pinned role and exact catalog entry", () => {
  const roles = [
    "implementation",
    "research",
    "routine-execution",
    "architecture",
    "review",
    "independent_review",
    "cross-lab-review",
    "critical_security_gates",
    "critical_merge_gates",
    "complex_judgment",
    "security_and_high_blast_radius",
    "security_contracts",
    "notion-direct-mcp",
    "fable",
  ] as const;
  expect(pickerRoles).toEqual(roles);
  for (const [index, role] of roles.entries()) {
    const review = index >= 4 && index <= 8;
    const target =
      routeTargets[index < 3 ? 1 : index === 3 ? 0 : index === 12 ? 2 : index === 13 ? 4 : 3]!;
    const body = {
      ...selected,
      role,
      exclude_lab: review ? "google" : "",
      headroom: { [target.lab]: head },
      selected: { ...target, pace_band: "surplus" },
    };
    expect(
      decodePick(
        JSON.stringify(body),
        0,
        { role, ...(review ? { excludeLab: "google" as const } : {}) },
        hash,
        now,
        now,
        [target.lab],
      ),
    ).toEqual(body);
    if (review)
      expect(() =>
        decodePick(JSON.stringify({ ...body, exclude_lab: "" }), 0, { role }, hash, now, now, [
          target.lab,
        ]),
      ).toThrow();
  }
});
// Frozen from intercore 627e8c27 PickReceipt.rank with one eligible lab at a time.
// Keep the target catalog once. Missing models held at that band. Rank is the
// original preference index before lab exclusion, which determines fallback.
it("matches Layer 2 R2 ranks and fallback receipts for every role, band and target", () => {
  expect(Object.keys(frozen.roles).sort()).toEqual([...pickerRoles].sort());
  expect(Object.values(frozen.targets)).toHaveLength(routeTargets.length);
  expect(frozen.policy_sha256).toBe(hash);
  for (const role of pickerRoles) {
    const review = frozen.reviews.includes(role);
    expect(reviewRole(role)).toBe(review);
    for (const band of RouteBand.literals) {
      const choices: Record<string, { rank: number; fallback: boolean }> = frozen.roles[role][band];
      for (const target of routeTargets) {
        const expected = choices[target.model];
        const label = [role, band, target.model].join("/");
        expect(preference(role, target.model, band), label).toBe(expected?.rank ?? -1);
        expect(frozen.targets[target.model]).toEqual(target);
        const excludeLab = target.lab === "google" ? "openai" : "google";
        const body = {
          ...selected,
          role,
          exclude_lab: review ? excludeLab : "",
          headroom: { [target.lab]: { ...head, pace_band: band, eligible: band !== "hard_floor" } },
          selected: { ...frozen.targets[target.model], pace_band: band },
        };
        const replay = (fallback: boolean) =>
          decodePick(
            JSON.stringify({ ...body, fallback }),
            0,
            { role, ...(review ? { excludeLab } : {}) },
            hash,
            now,
            now,
            [target.lab],
          );
        for (const fallback of [false, true]) {
          if (expected?.fallback === fallback)
            expect(replay(fallback).selected, label).toEqual(body.selected);
          else expect(() => replay(fallback), label).toThrow();
        }
      }
    }
  }
});

it("latches support and floors across holds and skips invalid evidence", () => {
  const prior = {
    google: { generation: 3, prior_hard_floor: true, five_supported: true, observedAt: now - 100 },
  };
  expect(mergePrior(prior, decode(hold, 1))).toEqual({
    google: { ...prior.google, generation: 4, observedAt: now },
  });
  expect(mergePrior(prior, decode({ ...hold, reason: "invalid_input" }, 1))).toEqual({});
  expect(mergePrior(prior, decode(selected)).google?.prior_hard_floor).toBe(false);
});
it("diagnoses a policy symlink before invocation", async () => {
  const dir = NodeFS.mkdtempSync(NodeOS.tmpdir() + "/policy-test-");
  try {
    NodeFS.writeFileSync(dir + "/real", "policy");
    NodeFS.symlinkSync("real", dir + "/policy");
    await expect(
      validatePickerConfig({ binary: process.execPath, policy: dir + "/policy", hash }),
    ).rejects.toThrow(/symlink/);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
