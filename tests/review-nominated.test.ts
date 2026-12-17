import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { GATE_SCHEMA } from "../src/cases/files.ts";
import { compileGateFile, parseGateFile } from "../src/cases/gatefile.ts";
import { refereeCases } from "../src/cases/referee.ts";
import { review } from "../src/cli/review.ts";
import { Engine } from "../src/engine.ts";
import { fitActBar } from "../src/ledger/bars.ts";
import { isUnselected } from "../src/ledger/calibration.ts";
import { gradeOf } from "../src/ledger/evidence.ts";
import { JsonlLedger, labelHistory } from "../src/ledger/ledger.ts";
import { rng, shuffled } from "../src/math.ts";
import { judgeIf, RuleOracle } from "../src/oracles/rules.ts";
import { pick, pickVerdictFrom } from "../src/questions.ts";
import type { Oracle } from "../src/types.ts";

const gate = parseGateFile({
  schema: GATE_SCHEMA,
  id: "desk",
  task: "ticket",
  model: "jev-1",
  question: { kind: "judge", id: "q", prompt: "Is it eligible?" },
  state: { entries: [{ name: "item", from: "item", as: "field" }] },
  reversible: true,
  floors: [],
  policy: { actAbove: 0.8 },
  promise: 0.9,
});
const model = "llama-3";
let dir: string;
let ledger: JsonlLedger;
beforeEach(async () => {
  dir = await mkdtemp(join(process.cwd(), "ratchet-nominations-"));
  ledger = new JsonlLedger(join(dir, "ledger.jsonl"));
  await writeFile(join(dir, "gate.json"), JSON.stringify(gate));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
function terminal(...answers: string[]) {
  const printed: string[] = [];
  return {
    print: (s: string) => printed.push(s),
    ask: async (s: string) => {
      printed.push(s);
      return answers.shift();
    },
    transcript: () => printed.join(""),
    states: () =>
      printed.flatMap((s) => /^\n--- \d+ of \d+ ---\n([\s\S]*)\n$/.exec(s)?.slice(1) ?? []),
  };
}
const argv = () => [ledger.path, "--gate", "desk", "--nominated", "--seed", "47"];

async function nominate(states: readonly string[], truths: Readonly<Record<string, boolean>> = {}) {
  const engine = new Engine({
    ledger,
    keepState: true,
    oracle: new RuleOracle([judgeIf(/./, 0.98)]),
  });
  const first = engine.gate(compileGateFile(gate).spec);
  for (const state of states) {
    const { recordId } = await first.ask(state);
    const truth = truths[state];
    if (truth !== undefined)
      await engine.label(recordId, { correct: truth, truth, source: "case:census:private" });
  }
  const oracle = new RuleOracle([judgeIf(/^split/, 0.04), judgeIf(/^same/, 0.93)]);
  await refereeCases({ gate, ledger, model, oracle });
}
const originals = async () => (await ledger.all()).filter((r) => r.gateId === gate.id);

it("blindly reviews the two kinds of contradiction once each, keeping their denominators separate", async () => {
  await nominate(["split-A", "split-B", "same-C", "same-D", "same-E", "failed"], {
    "split-B": false,
    "same-C": false,
    "same-D": true,
    failed: false,
  });
  const io = terminal("n", "n", "n");
  const result = await review([...argv(), "--reviewer", "ana"], io);
  expect(result.exitCode, result.output).toBe(0);
  expect(io.states().sort()).toEqual(["same-C", "split-A", "split-B"]);
  expect(io.transcript()).toContain("Question: Is it eligible?");
  expect(io.transcript()).not.toMatch(
    /0\.98|0\.04|0\.93|private|true|false|lean|llama|jev|referee/i,
  );
  expect(result.output).toContain("2 of 2 reviewed rows where the two judges disagreed");
  expect(result.output).toContain("does not measure the gate's error rate");
  expect(result.output).toContain("Agreements were not sampled");
  const rows = await originals();
  for (const row of rows.slice(0, 3)) {
    expect(row.outcome).toMatchObject({
      queue: "nominated",
      source: "review:blind:ana",
      truth: false,
      correct: false,
    });
    expect(row.outcome?.note ?? "").not.toMatch(/llama|referee/);
  }
  expect(rows.slice(0, 3).map((r) => isUnselected(r))).toEqual([false, true, true]);
  expect(rows[2]?.outcome?.note).toContain("case:census:private");
  expect(
    rows
      .slice(3)
      .flatMap(labelHistory)
      .some((o) => o.queue === "nominated"),
  ).toBe(false);
  expect(
    (await ledger.all()).filter((r) => r.gateId === "desk.referee").flatMap(labelHistory),
  ).toEqual([]);
  const again = terminal();
  expect((await review(argv(), again)).output).toContain("no unreviewed nominations");
  expect(again.states()).toEqual([]);
});

it("uses a seeded uniform draw without replacement, and keeps targeted rows in the regular draw", async () => {
  const states = Array.from({ length: 10 }, (_, i) => `split-${i}`);
  await nominate([...states, "same-outside"]);
  const flags = ["--dir", dir, "--nominated", "--sample", "3", "--seed", "47"];
  for (const answers of [
    ["s", "s", "s"],
    ["y", "y", "y"],
  ]) {
    const io = terminal(...answers);
    const result = await review(flags, io);
    expect(result.output).toContain("draw probability 3/10");
    expect(io.states()).toEqual(shuffled(states, rng(47)).slice(0, 3));
  }
  const io = terminal(...Array<string>(11).fill("y"));
  await review([ledger.path, "--gate", "desk", "--seed", "47"], io);
  expect(io.states()).toHaveLength(11);
  expect((await originals()).every((r) => isUnselected(r))).toBe(true);
});

it("fits no bar from nominated-only blind labels, while a census of the very same rows does", async () => {
  await nominate(Array.from({ length: 40 }, (_, i) => `split-${i}`));
  const io = terminal(...Array<string>(40).fill("y"));
  const result = await review([...argv(), "--sample", "40"], io);
  expect(result.exitCode, result.output).toBe(0);
  const rows = await originals();
  expect(rows.filter((r) => r.outcome?.queue === "nominated")).toHaveLength(40);
  const opts = { target: 0.9, minSupport: 30 };
  expect(fitActBar(rows, opts)).toEqual({});
  expect(gradeOf(rows)).toMatchObject({ kind: "none", targeted: 40, unselected: 0 });
  for (const row of rows)
    await ledger.label(row.id, {
      at: row.at,
      correct: true,
      truth: true,
      source: "case:census:desk",
    });
  const census = await originals();
  expect(fitActBar(census, opts)).toMatchObject({ fittedFrom: "unselected", fitted: { n: 40 } });
  expect(gradeOf(census)).toMatchObject({ kind: "estimated", n: 40 });
});

it("records answers before advancing, excludes other queues and refuses piped answers", async () => {
  await nominate(["split-a", "split-b"]);
  expect((await review(argv())).output).toContain("interactive terminal");
  for (const flag of ["--planned", "--denied", "--adjudicate", "--audits"])
    expect((await review([...argv(), flag], terminal())).exitCode).toBe(2);
  let calls = 0;
  let seen = 0;
  const result = await review(argv(), {
    print() {},
    async ask() {
      if (!calls++) return "y";
      seen = (await originals()).filter((r) => r.outcome?.queue === "nominated").length;
      throw new Error("closed");
    },
  });
  expect(seen).toBe(1);
  expect(result.exitCode).toBe(2);
  expect(result.output).toContain("does not measure the gate's error rate");
});

it("takes option order from the gate file, never from a judge's probabilities", async () => {
  const file = parseGateFile({
    ...gate,
    question: pick("Which team?", ["Desk", "Sales"], { id: "team" }),
  });
  await writeFile(join(dir, "gate.json"), JSON.stringify(file));
  const vote = (p: number): Oracle =>
    new RuleOracle([(_, q) => (q.kind === "pick" ? pickVerdictFrom(q, [p, 1 - p]) : undefined)]);
  const engine = new Engine({ ledger, keepState: true, oracle: vote(0.92) });
  await engine.gate(compileGateFile(file).spec).ask("question about a bill");
  await refereeCases({ gate: file, ledger, model, oracle: vote(0.12) });
  const io = terminal("9", "2");
  const result = await review(["--dir", dir, "--nominated", "--seed", "2"], io);
  expect(result.exitCode, result.output).toBe(0);
  expect(io.transcript()).toContain("1. Desk\n  2. Sales");
  expect(io.transcript()).not.toMatch(/0\.92|0\.12/);
  expect((await originals())[0]?.outcome).toMatchObject({
    truth: "Sales",
    correct: false,
    queue: "nominated",
  });
});
