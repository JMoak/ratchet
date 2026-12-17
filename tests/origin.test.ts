import { describe, expect, it } from "vitest";
import { evaluateAcceptance, isPlannedAct } from "../src/acceptance.ts";
import { Engine } from "../src/engine.ts";
import { gradeOf } from "../src/ledger/evidence.ts";
import { MemoryLedger } from "../src/ledger/ledger.ts";
import {
  caseTag,
  caseTagOf,
  groupTag,
  HISTORY_TAG,
  HOLDOUT_TAG,
  isHistory,
  isHoldout,
  isSecondOpinion,
  isSelectedCase,
  SELECTION_TARGETED_TAG,
  SELECTION_UNKNOWN_TAG,
  secondOpinionTag,
} from "../src/ledger/origin.ts";
import { judgeIf, RuleOracle } from "../src/oracles/rules.ts";
import { judge } from "../src/questions.ts";

const PROMISE = 0.98;

/** 149 distinct, correct, census-labelled acts of one gate, each tagged with `tags`. */
async function acts(tags: readonly string[]): Promise<MemoryLedger> {
  const ledger = new MemoryLedger();
  const engine = new Engine({ ledger, oracle: new RuleOracle([judgeIf(/ok/, 0.99)]) });
  const gate = engine.gate({
    id: "g",
    question: judge("OK?", { id: "q" }),
    policy: { actAbove: 0.9 },
    evidenceVersion: "1",
    promisedAccuracy: PROMISE,
  });
  await gate.rollout.evaluate();
  for (let i = 0; i < 149; i++) {
    const asked = await gate.ask(`ok ${i}`, { tags: [...tags, groupTag(`c${i}`)] });
    await engine.label(asked.recordId, { truth: true, correct: true, source: "case:census:desk" });
  }
  return ledger;
}

describe("origin tags", () => {
  it("reads the tags a replayed row carries", () => {
    const row = { tags: [caseTag("refund.approve", "R-1"), HISTORY_TAG, HOLDOUT_TAG] };
    expect(isHistory(row)).toBe(true);
    expect(isHoldout(row)).toBe(true);
    expect(caseTagOf(row)).toBe("case:refund.approve:R-1");
    expect(isSelectedCase(row)).toBe(false);
    expect(isSelectedCase({ tags: [SELECTION_TARGETED_TAG] })).toBe(true);
    expect(isSelectedCase({ tags: [SELECTION_UNKNOWN_TAG] })).toBe(true);
    expect(isHistory({ tags: [] })).toBe(false);
    expect(caseTagOf({ tags: ["session:1"] })).toBeUndefined();
  });
});

describe("history never qualifies a gate", () => {
  it("a clean planned sample of fresh acts is measured, and promotes", async () => {
    const ledger = await acts([]);
    const rows = await ledger.all();
    expect(rows.every(isPlannedAct)).toBe(true);
    expect(evaluateAcceptance(rows, { target: PROMISE }).status).toBe("accepted");
    expect(gradeOf(rows, { plan: { target: PROMISE } }).kind).toBe("measured");
  });

  it("the same acts replayed from history are not planned acts: no sample, no measured grade", async () => {
    const ledger = await acts([HISTORY_TAG]);
    const rows = await ledger.all();
    expect(rows.some(isPlannedAct)).toBe(false);
    const result = evaluateAcceptance(rows, { target: PROMISE });
    expect(result.status).toBe("collecting");
    expect(result.status === "collecting" && result.acts).toBe(0);
    // The rows still describe the gate: 149 unselected census labels support an estimate.
    const grade = gradeOf(rows, { plan: { target: PROMISE } });
    expect(grade.kind).toBe("estimated");
  });

  it("Rollout does not promote on history rows recorded after its boundary", async () => {
    const ledger = new MemoryLedger();
    const engine = new Engine({ ledger, oracle: new RuleOracle([judgeIf(/ok/, 0.99)]) });
    const gate = engine.gate({
      id: "g",
      question: judge("OK?", { id: "q" }),
      policy: { actAbove: 0.9 },
      evidenceVersion: "1",
      promisedAccuracy: PROMISE,
    });
    await gate.ask("warm-up, before the boundary");
    await gate.rollout.evaluate();
    for (let i = 0; i < 160; i++) {
      const asked = await gate.ask(`ok ${i}`, { tags: [HISTORY_TAG, groupTag(`c${i}`)] });
      await engine.label(asked.recordId, {
        truth: true,
        correct: true,
        source: "case:census:desk",
      });
    }
    const status = await gate.rollout.evaluate();
    expect(status.mode).toBe("shadow");
    expect(status.acceptance?.status).toBe("collecting");
    expect(gate.mode).toBe("shadow");
  });
});

describe("a second opinion is not part of the question's own record", () => {
  it("referee rows under another gate do not move the per-question grade", async () => {
    const ledger = await acts([]);
    const engine = new Engine({ ledger, oracle: new RuleOracle([judgeIf(/ok/, 0.6)]) });
    const before = await engine.report({ targetAccuracy: PROMISE });
    expect(before.byQuestion.q?.grade.kind).toBe("measured");
    const referee = engine.gate({
      id: "g.referee",
      question: judge("OK?", { id: "q" }),
      policy: { actAbove: 1 },
      evidenceVersion: "referee",
    });
    for (const row of (await ledger.all()).slice(0, 40)) {
      await referee.ask(`ok ${row.id}`, { tags: [secondOpinionTag(row.id)] });
    }
    const rows = await ledger.all();
    expect(rows.filter(isSecondOpinion)).toHaveLength(40);
    const after = await engine.report({ targetAccuracy: PROMISE });
    expect(after.byQuestion.q?.grade).toEqual(before.byQuestion.q?.grade);
    expect(after.byGate.g?.grade).toEqual(before.byGate.g?.grade);
    expect(after.byGate["g.referee"]?.grade.kind).toBe("none");
    expect(after.records).toBe(before.records + 40);
  });
});
