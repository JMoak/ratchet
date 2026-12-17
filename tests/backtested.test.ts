import { describe, expect, it } from "vitest";
import { type AcceptancePlan, evaluateAcceptance, exactLowerBound } from "../src/acceptance.ts";
import { buildReport, renderReport } from "../src/cli/report.ts";
import { renderTrail, selectTrail } from "../src/cli/trail.ts";
import { Engine } from "../src/engine.ts";
import { gateEvidence } from "../src/ledger/bars.ts";
import { atLeast, describeBacktest, describeGrade, gradeOf } from "../src/ledger/evidence.ts";
import { MemoryLedger } from "../src/ledger/ledger.ts";
import {
  caseTag,
  DEV_TAG,
  GROUP_TAG_PREFIX,
  groupTag,
  HISTORY_TAG,
  HOLDOUT_TAG,
} from "../src/ledger/origin.ts";
import { judgeIf, RuleOracle } from "../src/oracles/rules.ts";
import { judge } from "../src/questions.ts";
import type { Oracle } from "../src/types.ts";

const at = "2026-12-01T12:00:00.000Z";
const plan: AcceptancePlan = {
  target: 0.98,
  group: { tagPrefix: GROUP_TAG_PREFIX, maxPerGroup: 1 },
};
const small = { ...plan, target: 0.5 }; // Five clean acts.
const rules = new RuleOracle([judgeIf(/review/, 0.6), judgeIf(/ok/, 0.99)]);

function desk(
  ledger = new MemoryLedger(),
  change: { id?: string; model?: string; version?: string; prompt?: string; bar?: number } = {},
) {
  const model = change.model ?? "desk-1";
  const oracle: Oracle = {
    id: model,
    decide: async (state, qs) => (await rules.decide(state, qs)).map((d) => ({ ...d, model })),
  };
  const engine = new Engine({ ledger, oracle });
  const gate = engine.gate({
    id: change.id ?? "desk",
    question: judge(change.prompt ?? "Approve?", { id: "q" }),
    policy: { actAbove: change.bar ?? 0.9 },
    evidenceVersion: change.version ?? "v1",
    promisedAccuracy: plan.target,
    rollout: { group: { tagPrefix: GROUP_TAG_PREFIX, maxPerGroup: 1 } },
  });
  async function ask(
    id: string,
    opts: {
      stage?: "dev" | "holdout" | "fresh";
      group?: string;
      state?: string;
      truth?: boolean;
      pending?: boolean;
      source?: string;
    } = {},
  ) {
    const stage = opts.stage ?? "holdout";
    const tags = [caseTag("refund", id), groupTag(opts.group ?? id)];
    if (stage !== "fresh") tags.push(HISTORY_TAG, stage === "dev" ? DEV_TAG : HOLDOUT_TAG);
    const asked = await gate.ask(opts.state ?? `ok ${id}`, { tags });
    const truth = opts.truth ?? true;
    if (!opts.pending)
      await engine.label(asked.recordId, {
        truth,
        correct: truth,
        source: opts.source ?? "case:census:desk",
        at,
      });
    return asked.recordId;
  }
  async function batch(n: number, stage: "holdout" | "fresh" | "dev" = "holdout") {
    for (let i = 0; i < n; i++) await ask(`${stage}-${i}`, { stage });
  }
  return { ledger, engine, gate, ask, batch };
}

describe("one sealed historical sample", () => {
  it("passes the exact 149-act test and never promotes, then yields to a fresh measurement", async () => {
    const { ledger, gate, batch } = desk();
    await gate.rollout.evaluate();
    await batch(149);
    const rows = await ledger.all();
    const g = gradeOf(rows, { plan });
    expect(g).toMatchObject({
      kind: "backtested",
      errors: 0,
      groups: 149,
      sampleSize: 149,
      sources: { census: 149 },
      at,
    });
    expect(describeGrade(g)).toBe(
      "backtested as of 2026-12-01: agreed with the recorded answers on 149 of 149 planned historical acts from 149 groups (labels: census 149); exact 95% lower bound 98.01% >= promised 98.0%, assuming independent groups and correct labels; historical evidence, shadow only",
    );
    expect(atLeast(g, "estimated")).toBe(true);
    expect(atLeast(g, "backtested")).toBe(true);
    expect(atLeast(g, "measured")).toBe(false);
    expect(evaluateAcceptance(rows, plan)).toMatchObject({ status: "collecting", acts: 0 });
    expect(await gate.rollout.evaluate()).toMatchObject({
      mode: "shadow",
      acceptance: { status: "collecting", acts: 0 },
    });
    const evidence = gateEvidence(rows, { plan });
    expect(evidence.bar).toEqual({});
    expect(evidence.backtest).toMatchObject({ status: "passed" });
    expect(renderReport(buildReport("desk", rows, {}))).toContain(describeGrade(g));
    expect(renderTrail(selectTrail("desk", rows, { last: 1 }))).toContain(describeGrade(g));

    await batch(149, "fresh");
    const full = await ledger.all();
    expect(gateEvidence(full, { plan })).toMatchObject({
      grade: { kind: "measured" },
      backtest: { status: "passed" },
    });
    expect(renderTrail(selectTrail("desk", full, { last: 1 }))).toContain(
      "historical backtest passed",
    );
    expect(await gate.rollout.evaluate()).toMatchObject({
      mode: "enforce",
      grade: { kind: "measured" },
    });
  });

  it("keeps a failed backtest separate from an estimate and never slides past a wrong act", async () => {
    const { ledger, ask, batch } = desk();
    await batch(30, "dev");
    await ask("wrong", { truth: false });
    await batch(149);
    const rows = await ledger.all();
    const { grade, backtest, bar } = gateEvidence(rows, { plan });
    expect(grade).toMatchObject({ kind: "estimated", n: 30, history: 30, accuracy: 1 });
    expect(bar.fitRows).toBe(30);
    expect(backtest).toMatchObject({
      status: "failed",
      errors: 1,
      lowerBound: exactLowerBound(148, 149),
    });
    if (!backtest) throw new Error("missing failed test");
    const failure = describeBacktest(backtest);
    expect(failure).toMatch(
      /failed as of 2026-12-01: 1 wrong of 149 planned acts.*exact 95% lower bound 96\.\d+% < promised 98\.0%/,
    );
    for (const text of [
      renderReport(buildReport("desk", rows, {})),
      renderTrail(selectTrail("desk", rows, { last: 1 })),
    ]) {
      expect(text).toContain("30 from replayed history");
      expect(
        text.split("\n").some((line) => line.includes(failure) && !line.includes("estimated")),
      ).toBe(true);
    }
  });

  it("takes the first acts in ledger order, before labels, counting retries once and capping groups", async () => {
    const { ledger, engine, ask } = desk();
    await ask("held", { state: "review" });
    const missing = await ask("first", { pending: true });
    await ask("retry", { state: "ok first" });
    await ask("second", { group: "first" });
    const third = await ask("third", { source: "case:outcome:desk" });
    const fourth = await ask("fourth");
    const fifth = await ask("fifth");
    const drawn = [missing, third, fourth, fifth];
    const read = async () => gradeOf(await ledger.all(), { plan: small }, true);
    const early = await read();
    expect(early.backtest).toMatchObject({ status: "collecting", acts: 4, sample: drawn });
    expect(early.backtest && describeBacktest(early.backtest)).toContain("4 of 5");
    const sixth = await ask("sixth");
    await ask("seventh");
    const waiting = await read();
    expect(waiting.backtest).toMatchObject({
      status: "awaiting-labels",
      sample: [...drawn, sixth],
      unlabelled: 2,
      untrusted: 1,
    });
    expect(waiting.backtest && describeBacktest(waiting.backtest)).toContain(
      "awaiting labels: 2 of 5",
    );
    await engine.label(missing, { correct: false, truth: false, source: "review:blind:staff" });
    expect((await read()).backtest).toMatchObject({ status: "awaiting-labels", unlabelled: 1 });
  });

  it("reports zero eligible acts even without an inferred bar", async () => {
    const { ledger, ask } = desk();
    await ask("unanswered", { state: "unmatched", pending: true });
    const rows = await ledger.all();
    expect(renderTrail(selectTrail("desk", rows, {}))).toContain("collecting: 0 of 149");
  });

  it("counts distinct earlier configurations, including non-acts, across the trail's policy slices", async () => {
    const ledger = new MemoryLedger();
    for (const change of [
      { bar: 0.8 },
      { prompt: "Should we approve?" },
      { version: "v0" },
      { model: "desk-0" },
    ]) {
      const prior = desk(ledger, change);
      await prior.ask("holdout-0", { state: "review", pending: true });
      await prior.ask("holdout-1");
    }
    await desk(ledger, { id: "other" }).ask("holdout-1");
    await desk(ledger, { version: "unrelated" }).ask("elsewhere");
    await desk(ledger).batch(5);
    const rows = await ledger.all();
    const { grade, backtest } = gateEvidence(rows, { plan: small });
    expect(grade.kind).toBe("none");
    expect(backtest).toMatchObject({ status: "re-read", priorConfigurations: 4 });
    expect(backtest).not.toHaveProperty("sample");
    const trail = selectTrail("l", rows, { gate: "desk", last: 1, target: small.target });
    expect(trail.bars.at(-1)?.backtest).toMatchObject({
      status: "re-read",
      priorConfigurations: 4,
    });
    expect(renderTrail(trail)).toContain("holdout re-read, 4 earlier configurations");
  });

  it("does not withdraw a first read for later attempts, other gates or unrelated cases", async () => {
    const { ledger, ask, batch, gate } = desk();
    await desk(ledger, { version: "v0" }).ask("other-case");
    await desk(ledger, { id: "other-gate" }).ask("holdout-1");
    // A split tag alone is not historical evidence or a different configuration.
    await gate.ask("review", { tags: [caseTag("refund", "holdout-1"), HOLDOUT_TAG] });
    await batch(5);
    await desk(ledger, { version: "v2" }).ask("holdout-1");
    await ask("holdout-1");
    expect(gradeOf(await ledger.all(), { plan: small }).kind).toBe("backtested");
  });
});
