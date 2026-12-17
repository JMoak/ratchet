import { describe, expect, it, vi } from "vitest";
import { CASE_SCHEMA, type Case, type CaseAnswer, type CaseSnapshot } from "../src/cases/case.ts";
import { GATE_SCHEMA, type GateFile } from "../src/cases/files.ts";
import { shadowCases } from "../src/cases/run.ts";
import { labelHistory, MemoryLedger } from "../src/ledger/ledger.ts";
import {
  caseTag,
  DEV_TAG,
  groupTag,
  HISTORY_TAG,
  SELECTION_TARGETED_TAG,
  SELECTION_UNKNOWN_TAG,
} from "../src/ledger/origin.ts";
import { leadMatches, truthFits } from "../src/ledger/truth.ts";
import { judgeIf, RuleOracle } from "../src/oracles/rules.ts";
import {
  judge,
  judgeVerdictFrom,
  pick,
  pickVerdictFrom,
  rate,
  rateVerdictFrom,
} from "../src/questions.ts";
import type { Oracle } from "../src/types.ts";

const gate: GateFile = {
  schema: GATE_SCHEMA,
  id: "desk",
  task: "refund",
  question: judge("Approve?", { id: "approve" }),
  state: { entries: [{ name: "reason", from: "reason", as: "untrusted" }] },
  floors: [],
  reversible: true,
  policy: { actAbove: 0.9 },
  promise: 0.95,
};
const oracle = new RuleOracle([judgeIf(/reason/, 0.99)]);
function example(id: string, extra: Partial<CaseSnapshot> = {}): Case {
  const head = { schema: CASE_SCHEMA, task: gate.task, id } as const;
  return {
    task: head.task,
    id,
    snapshot: {
      ...head,
      kind: "snapshot",
      at: "2026-01-02",
      selection: { kind: "census" },
      input: { reason: `input ${id}` },
      ...extra,
    },
    answers: [
      {
        ...head,
        kind: "answer",
        at: "2026-01-03",
        truth: true,
        route: "direct",
        exposed: false,
        source: "desk:person",
        note: "label only",
      },
    ],
    observations: [
      {
        ...head,
        kind: "observation",
        value: "not evidence",
        property: "after",
        at: null,
        source: "desk:audit",
      },
    ],
  };
}

describe("typed imported truths", () => {
  it("scores the lead including ties, independently of the action policy", () => {
    const j = judge("Yes?", { id: "j" });
    const p = pick("Who?", ["a", "b"], { id: "p" });
    const r = rate("Risk?", ["low", "high"], { id: "r" });
    expect(leadMatches(judgeVerdictFrom(j, 0.5), true)).toBe(true);
    expect(leadMatches(judgeVerdictFrom(j, 0.3), true)).toBe(false);
    expect(truthFits(j, "true")).toBe(false);
    expect(leadMatches(pickVerdictFrom(p, [0.1, 0.9]), "b")).toBe(true);
    expect(truthFits(p, "missing")).toBe(false);
    expect(truthFits(p, "b")).toBe(true);
    expect(leadMatches(rateVerdictFrom(r, [0.9, 0.1]), "low")).toBe(true);
    expect(truthFits(r, false)).toBe(false);
    expect(truthFits(r, "medium")).toBe(false);
    expect(truthFits(r, "high")).toBe(true);
  });
});

it("replays only this task oldest first, tagging the split, group and selection without leaking the answer", async () => {
  const ledger = new MemoryLedger();
  const calls: string[] = [];
  const spy: Oracle = {
    id: "spy",
    decide: (s, qs) => {
      calls.push(s);
      return oracle.decide(s, qs);
    },
  };
  const cases = [
    example("undated", { at: null, selection: { kind: "unknown" } }),
    example("b", { selection: { kind: "targeted" } }),
    example("a", { split: "dev", group: "one" }),
    example("first", { at: "2026-01-01" }),
    { ...example("other"), task: "ignored" },
  ];
  const args = { gate, ledger, oracle: spy, cases };
  expect((await shadowCases(args)).stages.development).toMatchObject({
    asked: 4,
    labels: { census: 4 },
  });
  const rows = await ledger.all();
  expect(rows.map((r) => r.tags)).toEqual([
    [caseTag("refund", "first"), HISTORY_TAG],
    [caseTag("refund", "a"), groupTag("one"), HISTORY_TAG, DEV_TAG],
    [caseTag("refund", "b"), SELECTION_TARGETED_TAG, HISTORY_TAG],
    [caseTag("refund", "undated"), SELECTION_UNKNOWN_TAG, HISTORY_TAG],
  ]);
  expect(rows.map((r) => r.state)).toEqual(calls);
  expect(calls.join("")).not.toMatch(/label only|not evidence|desk:person/);
  expect(rows.every((r) => r.mode === "shadow" && r.action === "review" && r.soft === "act")).toBe(
    true,
  );
  expect((await shadowCases(args)).stages.development).toMatchObject({
    already: 4,
    asked: 0,
    repaired: 0,
  });
  expect(calls).toHaveLength(4);
  for (const changed of [
    { ...gate, policy: { actAbove: 0.98 } },
    { ...gate, state: { ...gate.state, title: "Another view" } },
    { ...gate, question: judge("A different question?", { id: "approve" }) },
    { ...gate, id: "other" },
  ])
    expect((await shadowCases({ ...args, gate: changed })).stages.development.asked).toBe(4);
});

it("refuses a holdout before making any calls, even beyond the limit", async () => {
  const ledger = new MemoryLedger();
  await expect(
    shadowCases({
      gate,
      ledger,
      oracle,
      cases: [example("a"), example("held", { split: "holdout" })],
      limit: 1,
    }),
  ).rejects.toThrow(/sealed/);
  expect(await ledger.all()).toEqual([]);
});

it.each([1, 2, 4])(
  "recovers an interruption before label %i without buying again or duplicating earlier answers",
  async (failAt) => {
    const ledger = new MemoryLedger();
    const c = example("a");
    const a = c.answers[0] as CaseAnswer;
    const cases = [
      {
        ...c,
        answers: [
          { ...a, route: "review" as const, truth: false },
          a,
          { ...a, route: "inferred" as const, at: null },
          { ...a, exposed: "unknown" as const },
          { ...a, truth: "not a boolean" },
        ],
      },
      example("b"),
    ];
    const real = ledger.label.bind(ledger);
    let n = 0;
    const label = vi.spyOn(ledger, "label").mockImplementation(async (id, o) => {
      if (++n === failAt) throw new Error("interrupted");
      return real(id, o);
    });
    const args = { gate, ledger, oracle, cases };
    await expect(shadowCases(args)).rejects.toThrow("interrupted");
    const [original] = await ledger.all();
    label.mockRestore();
    const result = (await shadowCases(args)).stages.development;
    expect(result).toMatchObject({ asked: 1, repaired: 1, invalidTruths: 1 });
    const rows = await ledger.all();
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.outcome)).toBe(true);
    expect(rows[0]?.id).toBe(original?.id);
    expect(rows[0]?.labels?.map((l) => l.source)).toEqual([
      "case:inferred:desk:person",
      "case:assisted:desk:person",
      "case:census:desk:person",
      "case:blind:desk:person",
    ]);
    expect(rows[0]?.outcome).toMatchObject({
      correct: false,
      truth: false,
      at: a.at,
      note: a.note,
    });
    expect((await shadowCases(args)).stages.development).toMatchObject({
      asked: 0,
      already: 2,
      repaired: 0,
    });
    expect(await ledger.all()).toEqual(rows);
  },
);

it("attaches a delayed answer and keeps a subsequent outcome from hiding it", async () => {
  const ledger = new MemoryLedger();
  const c = example("one");
  const a = c.answers[0] as CaseAnswer;
  const run = async (answers: CaseAnswer[]) =>
    (await shadowCases({ gate, ledger, oracle, cases: [{ ...c, answers }] })).stages.development;
  expect((await run([])).labels.consequence).toBe(0);
  expect((await ledger.all())[0]?.outcome).toBeUndefined();
  expect(await run([a])).toMatchObject({ repaired: 1, asked: 0, labels: { census: 1 } });
  const next = [
    a,
    { ...a, route: "outcome" as const, source: "later:refund", truth: false, at: null },
  ];
  expect((await run(next)).labels.consequence).toBe(1);
  const [row] = await ledger.all();
  if (!row) throw new Error("no decision");
  expect(labelHistory(row).some((o) => o.source === "case:outcome:later:refund")).toBe(true);
  expect(row.outcome?.source).toBe("case:census:desk:person");
  expect(await run(next)).toMatchObject({ already: 1, asked: 0, repaired: 0 });
  expect(await ledger.all()).toEqual([row]);
});

it("does not label a failed-open verdict, retries it and respects the compiled one-way door", async () => {
  const ledger = new MemoryLedger();
  const args = { gate, ledger, cases: [example("one")] };
  const failed = await shadowCases({ ...args, oracle: new RuleOracle([]) });
  expect(failed.stages.development.failedOpen).toBe(1);
  expect((await ledger.all())[0]?.outcome).toBeUndefined();
  expect((await shadowCases({ ...args, oracle })).stages.development.asked).toBe(1);
  const fixed = { ...args, oracle: new RuleOracle([]), gate: { ...gate, reversible: false } };
  expect((await shadowCases(fixed)).stages.development).toMatchObject({
    asked: 1,
    floored: 1,
    failedOpen: 0,
  });
  expect((await ledger.all()).at(-1)).toMatchObject({
    strategy: "floored",
    action: "review",
    mode: "shadow",
  });
  expect((await shadowCases(fixed)).stages.development.already).toBe(1);
});

it("stops at the instance cap and a reopened day's cap, then continues with enough room", async () => {
  const ledger = new MemoryLedger();
  const decide = vi.fn(async (s: string, qs: Parameters<Oracle["decide"]>[1]) =>
    (await oracle.decide(s, qs)).map((d) => ({ ...d, cost: 0.25 })),
  );
  const args = {
    gate,
    ledger,
    oracle: { id: "priced", decide },
    cases: [example("a"), example("b"), example("c")],
  };
  const first = await shadowCases(args);
  expect(first.stoppedAtBudget).toBe(true);
  expect(first.stages.development).toMatchObject({ asked: 2, cost: 0.5 });
  const second = await shadowCases(args);
  expect(second.stoppedAtBudget).toBe(true);
  expect(second.stages.development.asked).toBe(0);
  expect((await ledger.all()).at(-1)?.detail?.budgetExhausted).toBe(true);
  expect(decide).toHaveBeenCalledTimes(2);
  const last = await shadowCases({ ...args, dailyBudgetUsd: 0.75 });
  expect(last.stoppedAtBudget).toBe(false);
  expect(last.stages.development).toMatchObject({ asked: 1, already: 2, cost: 0.25 });
  expect(decide).toHaveBeenCalledTimes(3);
});
