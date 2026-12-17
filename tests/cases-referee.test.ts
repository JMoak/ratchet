import { expect, it, vi } from "vitest";
import { evaluateAcceptance } from "../src/acceptance.ts";
import { GATE_SCHEMA } from "../src/cases/files.ts";
import { compileGateFile, parseGateFile } from "../src/cases/gatefile.ts";
import { refereeCases, refereeNominations, refereeReadout } from "../src/cases/referee.ts";
import { Engine } from "../src/engine.ts";
import { fitActBar, gateEvidence } from "../src/ledger/bars.ts";
import { gradeOf } from "../src/ledger/evidence.ts";
import { type DecisionRecord, labelHistory, MemoryLedger } from "../src/ledger/ledger.ts";
import { judgeIf, RuleOracle, type VerdictRule } from "../src/oracles/rules.ts";
import { pick, pickVerdictFrom, rate, rateVerdictFrom } from "../src/questions.ts";
import type { Oracle } from "../src/types.ts";

const gate = parseGateFile({
  schema: GATE_SCHEMA,
  id: "desk",
  task: "refund",
  model: "typesafe/jev-1.13",
  question: {
    kind: "judge",
    id: "approve",
    prompt: "Approve?",
    criteria: { yes: "Eligible", no: "Ineligible" },
  },
  state: { entries: [{ name: "reason", from: "reason", as: "untrusted" }] },
  floors: [],
  reversible: true,
  policy: { actAbove: 0.8 },
  promise: 0.9,
});
const model = "anthropic/claude-haiku";
const primary = "typesafe/jev-1.13-20261001";

function pinned(pin: string, ...rules: VerdictRule[]): Oracle {
  const oracle = new RuleOracle(rules);
  return {
    id: pin,
    decide: async (s, qs) => (await oracle.decide(s, qs)).map((d) => ({ ...d, model: pin })),
  };
}

function desk(
  ledger: MemoryLedger,
  oracle = pinned(primary, judgeIf(/./, 0.97)),
  keepState = true,
) {
  const engine = new Engine({ ledger, oracle, keepState });
  return { engine, desk: engine.gate(compileGateFile(gate).spec) };
}

it("asks only the original question and rendered state, keeping the evidence boundary on the second gate", async () => {
  const ledger = new MemoryLedger();
  const { desk: first, engine } = desk(ledger);
  const state = compileGateFile(gate).project({ reason: "a torn parcel" });
  const tags = ["origin:history", "split:dev", "case:refund:7", "group:one", "selection:unknown"];
  const { recordId } = await first.ask(state, { tags: [...tags, "audit", "private"] });
  await engine.label(recordId, {
    truth: false,
    correct: false,
    source: "case:census:private",
    note: "label only",
  });
  const [original] = await ledger.all();
  const oracle = pinned(`${model}-20261217`, judgeIf(/parcel/, 1));
  const spy = vi.spyOn(oracle, "decide");
  // Even a newly added floor on the same rubric cannot settle a referee request.
  const input = { gate: { ...gate, reversible: false }, ledger, model, oracle };
  expect(await refereeCases(input)).toMatchObject({
    asked: 1,
    pairs: 1,
    differ: 0,
    stages: { development: { asked: 1 } },
  });
  expect(spy.mock.calls[0]?.slice(0, 2)).toEqual([state.text, [gate.question]]);
  expect(JSON.stringify(spy.mock.calls)).not.toMatch(/private|label only|0\.97|jev/);
  const rows = await ledger.all();
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual(original);
  expect(rows[1]).toMatchObject({
    gateId: "desk.referee",
    mode: "shadow",
    action: "review",
    soft: "review",
    strategy: "single",
    questionHash: original?.questionHash,
    stateHash: original?.stateHash,
    trustedHash: state.trustedHash,
    untrusted: state.untrusted,
    tags: expect.arrayContaining([...tags, `of:${recordId}`]),
  });
  expect(rows[1]?.tags).not.toContain("audit");
  expect(rows[1]?.tags).not.toContain("private");
  expect(rows[1]?.outcome).toBeUndefined();
  expect(rows[1]?.labels).toBeUndefined();
  expect(await refereeCases(input)).toMatchObject({ asked: 0, pairs: 1 });
  expect(await refereeCases({ ...input, model: `${model}-20261217` })).toMatchObject({ asked: 0 });
  expect(spy).toHaveBeenCalledTimes(1);
  expect(await ledger.all()).toEqual(rows);
});

it("skips other gates, changed criteria, missing states, failed answers, floors and bypasses, then retries only a failed referee", async () => {
  const ledger = new MemoryLedger();
  const { desk: first } = desk(ledger);
  await first.ask("one");
  await first.ask("two");
  const [r] = (await ledger.all()) as DecisionRecord[];
  if (!r) throw new Error("missing original");
  for (const [id, change] of Object.entries({
    other: { gateId: "different" },
    floor: { strategy: "floored" },
    rule: { strategy: "bypass" },
  }))
    await ledger.append({ ...r, id, ...change });
  await desk(ledger, undefined, false).desk.ask("missing");
  await desk(ledger, new RuleOracle([])).desk.ask("timeout");
  await new Engine({ ledger, oracle: pinned(primary, judgeIf(/./, 0.9)), keepState: true })
    .gate({
      id: gate.id,
      question: { ...gate.question, kind: "judge", criteria: { yes: "Different" } },
      policy: gate.policy,
    })
    .ask("old criteria");
  const input = { gate, ledger, model };
  const fail = await refereeCases({ ...input, oracle: pinned(model, judgeIf(/one/, 0.2)) });
  expect(fail).toMatchObject({ asked: 2, failedOpen: 1, pairs: 1 });
  expect(refereeNominations(await ledger.all(), gate.id).size).toBe(1);
  const oracle = pinned(model, judgeIf(/./, 0.99));
  const calls = vi.spyOn(oracle, "decide");
  expect(await refereeCases({ ...input, oracle })).toMatchObject({ asked: 1, pairs: 2, differ: 1 });
  expect(calls.mock.calls.map(([s]) => s)).toEqual(["two"]);
  expect(await refereeCases({ ...input, oracle })).toMatchObject({ asked: 0, pairs: 2 });
  expect(await refereeCases({ ...input, model: "other-1" })).toMatchObject({ asked: 2, pairs: 0 });
});

it("checks every eligible row's recorded family before paying, and rejects a provider that returns the gate's family", async () => {
  const ledger = new MemoryLedger();
  await desk(ledger, pinned("llama-3", judgeIf(/./, 0.8))).desk.ask("first");
  await desk(ledger).desk.ask("last");
  const oracle = pinned("jev-1.14", judgeIf(/./, 0.9));
  const spy = vi.spyOn(oracle, "decide");
  await expect(
    refereeCases({ gate, ledger, model: "jev-1.14-fp8", limit: 1, oracle }),
  ).rejects.toThrow(/both jev/);
  expect(spy).not.toHaveBeenCalled();
  await expect(refereeCases({ gate, ledger, model, oracle })).rejects.toThrow(/both jev/);
  expect(refereeReadout(await ledger.all(), gate, model).pairs).toBe(1);
  expect(refereeNominations(await ledger.all(), gate.id).size).toBe(0);
});

it("counts all disagreements, but only fit-eligible recorded answers in the two-by-two table", async () => {
  const ledger = new MemoryLedger();
  const { desk: first, engine } = desk(ledger);
  for (const [state, truth, source] of [
    ["both", true, "case:census:desk"],
    ["gate", true, "review:blind:x"],
    ["referee", false, "case:blind:desk"],
    ["neither", false, "case:census:desk"],
    ["assisted", false, "case:assisted:desk"],
    ["consequence", true, "case:outcome:desk"],
    ["targeted", true, "review:blind"],
    ["selected", true, "case:census:desk"],
  ] as const) {
    const { recordId } = await first.ask(state, {
      tags: state === "selected" ? ["selection:targeted"] : [],
    });
    await engine.label(recordId, {
      truth,
      correct: truth,
      source,
      ...(state === "targeted" ? { queue: "nominated" as const } : {}),
    });
  }
  await first.ask("unlabelled");
  const oracle = pinned(model, judgeIf(/^(gate|referee|unlabelled)$/, 0.2), judgeIf(/./, 0.5));
  const result = await refereeCases({ gate, ledger, oracle, model });
  expect(result).toMatchObject({
    pairs: 9,
    differ: 3,
    table: { both: 1, gateOnly: 1, refereeOnly: 1, neither: 1 },
  });
  const bound = result.disagreements[0];
  if (!bound) throw new Error("missing bound");
  expect(bound.via).toEqual({
    type: "disagreement",
    models: [primary, model],
    pairs: 9,
    rate: 1 / 3,
  });
  expect(gradeOf([], { borrowed: bound.via, borrowedAt: bound.at })).toEqual(bound);
  const rows = await ledger.all();
  expect(refereeReadout(rows, { ...gate, labels: { sources: ["blind"] } }, model).table).toEqual({
    both: 0,
    gateOnly: 1,
    refereeOnly: 1,
    neither: 0,
  });
  const last = rows.at(-1) as DecisionRecord;
  for (const extra of [
    { ...last, id: "duplicate" },
    { ...last, id: "different", questionHash: "old" },
    { ...last, id: "bad state", stateHash: "changed" },
  ])
    expect(refereeReadout([...rows, extra], gate, model).pairs).toBe(9);
});

it("keeps bounds separate across pins and reads binary correctness even on a label without truth", async () => {
  const ledger = new MemoryLedger();
  for (const [state, pin] of [
    ["a", primary],
    ["b", "jev-1.14"],
  ] as const) {
    const { desk: first, engine } = desk(ledger, pinned(pin, judgeIf(/./, 0.95)));
    const { recordId } = await first.ask(state);
    await engine.label(recordId, { source: "review:blind", correct: false });
  }
  const result = await refereeCases({
    gate,
    ledger,
    model,
    oracle: pinned(model, judgeIf(/a/, 0.9), judgeIf(/b/, 0.1)),
  });
  expect(result.table).toEqual({ both: 0, gateOnly: 0, refereeOnly: 1, neither: 1 });
  expect(result.disagreements.map((g) => g.via)).toEqual([
    { type: "disagreement", models: [primary, model], pairs: 1, rate: 0 },
    { type: "disagreement", models: ["jev-1.14", model], pairs: 1, rate: 1 },
  ]);
  expect([...refereeNominations(await ledger.all(), gate.id).values()]).toEqual([
    "record",
    "disagree",
  ]);
});

it("does not spend when the stored state is inconsistent or the second gate id is already taken", async () => {
  const ledger = new MemoryLedger();
  const { desk: first } = desk(ledger);
  await first.ask("a");
  const original = (await ledger.all())[0] as DecisionRecord;
  const factory = vi.fn(() => pinned(model, judgeIf(/./, 0.9)));
  const run = () => refereeCases({ gate, ledger, model, oracle: factory });
  await ledger.append({ ...original, id: "edited", state: "changed" });
  await expect(run()).rejects.toThrow(/stored state/);
  await ledger.append({ ...original, id: "unrelated", gateId: "desk.referee" });
  await expect(run()).rejects.toThrow(/already in use/);
  expect(factory).not.toHaveBeenCalled();
});

it("leaves the gate's fitted bar, grade and planned test unchanged even when every referee answer disagrees", async () => {
  const ledger = new MemoryLedger();
  const { engine, desk: first } = desk(ledger);
  const { plan } = compileGateFile(gate);
  for (let i = 0; i < 40; i++) {
    const { recordId } = await first.ask(`case ${i}`);
    await engine.label(recordId, { source: "case:census:desk", truth: true, correct: true });
  }
  async function evidence() {
    const rows = (await ledger.all()).filter((r) => r.gateId === gate.id);
    return {
      bar: fitActBar(rows, { target: 0.9, minSupport: 30 }),
      acceptance: evaluateAcceptance(rows, plan),
      grade: gateEvidence(rows, { levers: { target: 0.9 } }).grade,
      report: await engine.gateReport(gate.id),
      rows,
    };
  }
  const before = await evidence();
  expect(before.bar.fitted?.n).toBe(40);
  expect(before.acceptance.status).toBe("accepted");
  expect(before.grade.kind).toBe("measured");
  const input = { gate, ledger, model, oracle: pinned(model, judgeIf(/./, 0.01)) };
  expect(await refereeCases(input)).toMatchObject({ asked: 40, pairs: 40, differ: 40 });
  expect(await refereeCases(input)).toMatchObject({ asked: 0, pairs: 40 });
  expect((await ledger.all()).slice(40).flatMap(labelHistory)).toEqual([]);
  expect(await evidence()).toEqual(before);
});

it.each([
  pick("Desk?", ["A", "B"], { id: "desk" }),
  rate("Risk?", ["Low", "High"], { id: "risk" }),
])("compares the leading name for $kind, preserving all options", async (question) => {
  const file = parseGateFile({ ...gate, question });
  const ledger = new MemoryLedger();
  const vote = (pin: string, p: number) =>
    pinned(pin, (_, q) =>
      q.kind === "pick"
        ? pickVerdictFrom(q, [p, 1 - p])
        : q.kind === "rate"
          ? rateVerdictFrom(q, [p, 1 - p])
          : undefined,
    );
  const engine = new Engine({ ledger, keepState: true, oracle: vote(primary, 0.9) });
  const { recordId } = await engine.gate(compileGateFile(file).spec).ask("text");
  await engine.label(recordId, {
    truth: question.kind === "pick" ? "B" : "High",
    correct: false,
    source: "case:census:desk",
  });
  const result = await refereeCases({ gate: file, ledger, model, oracle: vote(model, 0.1) });
  expect(result).toMatchObject({ pairs: 1, differ: 1, table: { refereeOnly: 1 } });
});
