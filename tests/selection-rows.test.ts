import { describe, expect, it } from "vitest";
import { acceptanceProgress, evaluateAcceptance, isPlannedAct } from "../src/acceptance.ts";
import { checkGate } from "../src/cli/check.ts";
import { groupGates } from "../src/cli/common.ts";
import { buildReport, renderReport } from "../src/cli/report.ts";
import { Engine } from "../src/engine.ts";
import { exactBarFor, fitActBar, gateEvidence } from "../src/ledger/bars.ts";
import {
  disagreement,
  isUnselected,
  memberCorrelation,
  scoredForAct,
  scoredForYes,
  scoredFromLedger,
  scoredWithTruth,
} from "../src/ledger/calibration.ts";
import { panelFromLedger } from "../src/ledger/dependence.ts";
import { describeGrade, gradeOf } from "../src/ledger/evidence.ts";
import { actRows } from "../src/ledger/exact-bar.ts";
import { MemoryLedger, type ReviewQueue } from "../src/ledger/ledger.ts";
import {
  caseTag,
  HISTORY_TAG,
  HOLDOUT_TAG,
  SELECTION_TARGETED_TAG,
  SELECTION_UNKNOWN_TAG,
} from "../src/ledger/origin.ts";
import { buildProfile } from "../src/ledger/profile.ts";
import { judgeIf, RuleOracle } from "../src/oracles/rules.ts";
import { judge } from "../src/questions.ts";
import type { Oracle } from "../src/types.ts";

const plan = { target: 0.9 };
const fit = { ...plan, minSupport: 30 };
const rules = new RuleOracle([judgeIf(/ok/, 0.99)]);
function named(model: string): Oracle {
  return {
    id: model,
    decide: async (s, qs) => (await rules.decide(s, qs)).map((d) => ({ ...d, model })),
  };
}

async function fixture(panel = false) {
  const ledger = new MemoryLedger();
  const oracle = named("alpha-1");
  const engine = new Engine({ ledger, oracle });
  const gate = engine.gate({
    id: "desk",
    question: judge("Approve?", { id: "q" }),
    policy: { actAbove: 0.9 },
    evidenceVersion: "v1",
    promisedAccuracy: plan.target,
    ...(panel
      ? {
          strategy: {
            ensemble: { members: [{ oracle }, { oracle: named("beta-1") }], correlation: 0.5 },
          },
        }
      : {}),
  });
  await gate.rollout.evaluate();
  let n = 0;
  const write = async (count: number, tags: string[], queue?: ReviewQueue) => {
    for (let i = 0; i < count; i++) {
      const id = String(n++);
      const { recordId } = await gate.ask(`ok ${id}`, { tags: [caseTag("refund", id), ...tags] });
      await engine.label(recordId, {
        correct: true,
        truth: true,
        source: queue ? "review:blind:alex" : "case:census:desk",
        ...(queue ? { queue } : {}),
      });
    }
  };
  return { ledger, gate, write };
}

describe("export selection is independent of label trust", () => {
  for (const tag of [SELECTION_TARGETED_TAG, SELECTION_UNKNOWN_TAG]) {
    it(`${tag} enters neither exact test nor any fit, including the all-rows fallback`, async () => {
      const { ledger, gate, write } = await fixture();
      await write(40, [tag]);
      await write(40, [tag, HISTORY_TAG, HOLDOUT_TAG]);
      const rows = await ledger.all();
      expect(rows.some((r) => isUnselected(r))).toBe(false);
      expect(rows.some(isPlannedAct)).toBe(false);
      for (const reader of [
        scoredFromLedger,
        scoredForYes,
        scoredForAct,
        scoredWithTruth,
        actRows,
      ]) {
        expect(reader(rows)).toEqual([]);
        expect(reader(rows, { unselectedOnly: true })).toEqual([]);
      }
      expect(
        buildProfile(rows, { kind: "judge", model: "alpha-1" }, { ledgers: ["test"] }),
      ).toBeUndefined();
      expect(fitActBar(rows, fit)).toEqual({});
      expect(exactBarFor(rows, fit).bar.rows).toBe(0);
      expect(evaluateAcceptance(rows, plan)).toMatchObject({ status: "collecting", acts: 0 });
      expect(acceptanceProgress(rows, plan).acts).toBe(0);
      expect(await gate.rollout.evaluate()).toMatchObject({
        mode: "shadow",
        acceptance: { acts: 0 },
      });
      expect(gateEvidence(rows, { plan })).toMatchObject({
        grade: { kind: "none" },
        backtest: { status: "collecting", acts: 0 },
      });
      const why = describeGrade(gradeOf(rows, { plan }));
      expect(why).toMatch(
        /selection is targeted or unknown.*map.json.*selection.kind.*census.*random/,
      );
      expect(why).not.toContain("oracle's own confidence");
      const check = checkGate(groupGates(rows), {
        gate: "desk",
        promise: 0.9,
        minRows: 30,
        window: 100,
      });
      expect(check.acted.n).toBe(0);
      expect(check.ece).toBeUndefined();
      expect(check.pass).toBe(false);
      await write(8, []);
      const mixed = await ledger.all();
      expect(fitActBar(mixed, fit)).toEqual({ fittedFrom: "all", fitRows: 8 });
      expect(exactBarFor(mixed, fit).bar.rows).toBe(8);
      expect(gradeOf(mixed, { plan })).toMatchObject({ kind: "none", unselected: 8 });
      expect(acceptanceProgress(mixed, plan).acts).toBe(8);
    });
  }

  it("excludes selected exports from borrowed disagreement and both panel modes", async () => {
    const { ledger, write } = await fixture(true);
    await write(3, [SELECTION_TARGETED_TAG]);
    await write(3, [SELECTION_UNKNOWN_TAG]);
    expect(disagreement(await ledger.all())).toBeUndefined();
    await write(2, [], "denied");
    await write(2, [], "nominated");
    const rows = await ledger.all();
    expect(panelFromLedger(rows).rows).toEqual([]);
    expect(memberCorrelation(rows).n).toBe(0);
    await write(1, []);
    const after = await ledger.all();
    for (const unselectedOnly of [true, false]) {
      expect(panelFromLedger(after, { unselectedOnly }).rows).toHaveLength(1);
      expect(memberCorrelation(after, { unselectedOnly }).n).toBe(1);
    }
    expect(disagreement(after)?.via.pairs).toBe(5); // Label-free, so includes targeted reviews.
  });

  it("shows targeted review work separately and says why the bar has no eligible labels", async () => {
    const { ledger, write } = await fixture();
    await write(12, [], "denied");
    const report = buildReport("desk", await ledger.all(), {});
    expect(report.gates[0]).toMatchObject({
      targeted: 12,
      labelled: 0,
      unselected: 0,
      consequence: 0,
    });
    const text = renderReport(report);
    expect(text).toMatch(/consequence\s*\| targeted only/);
    expect(text).toMatch(/no act bar: .*12 labelled only through a targeted queue/);
    expect(text).not.toContain("no labelled row of a trusted source");
  });
});
