import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CASE_SCHEMA } from "../src/cases/case.ts";
import { GATE_SCHEMA, type GateFile } from "../src/cases/files.ts";
import { parseLock } from "../src/cases/lock.ts";
import { freeze } from "../src/cli/freeze.ts";
import { type ReviewIo, review } from "../src/cli/review.ts";
import { shadow } from "../src/cli/shadow.ts";
import { isUnselected } from "../src/ledger/calibration.ts";
import { JsonlLedger, labelHistory } from "../src/ledger/ledger.ts";
import { isHistory } from "../src/ledger/origin.ts";
import { judgeIf, RuleOracle } from "../src/oracles/rules.ts";
import { rate, rateVerdictFrom } from "../src/questions.ts";

let dir: string;
const path = (name: string) => join(dir, name);
const lockText = () => readFile(path("gate.lock.json"), "utf8");
const write = (name: string, text: string) => writeFile(path(name), text);
const ledger = () => new JsonlLedger(path("ledger.jsonl"));
const argv = () => ["--dir", dir, "--planned"];
const run = (io: ReviewIo, ...flags: string[]) => review([...argv(), ...flags], io);
const file: GateFile = {
  schema: GATE_SCHEMA,
  id: "desk",
  task: "refund",
  model: "jev-1",
  question: { kind: "judge", id: "q", prompt: "Eligible?", criteria: { yes: "Within terms" } },
  state: { entries: [{ name: "item", as: "field", from: "item" }] },
  reversible: true,
  floors: [],
  policy: { actAbove: 0.8 },
  promise: 0.5,
};
const oracle = new RuleOracle([
  judgeIf(/manual/, 0.3),
  judgeIf(/item/, 0.98),
  (_, q) => (q.kind === "rate" ? rateVerdictFrom(q, [0.92, 0.08]) : undefined),
]);
function item(
  id: string,
  opts: {
    group?: string;
    text?: string;
    history?: boolean;
    answer?: "direct" | "inferred";
  } = {},
) {
  const head = {
    schema: CASE_SCHEMA,
    task: file.task,
    id,
    at: opts.history ? "2025-01-01" : "2099-01-01",
  };
  const snapshot = JSON.stringify({
    ...head,
    kind: "snapshot",
    group: opts.group ?? id,
    split: "dev",
    input: { item: opts.text ?? id },
    selection: { kind: "census" },
  });
  if (!opts.answer) return snapshot;
  return `${snapshot}\n${JSON.stringify({ ...head, kind: "answer", route: opts.answer, truth: true, source: "private:person", exposed: false })}`;
}

async function replay() {
  const result = await shadow(["--dir", dir, "--live", "--json"], { oracle });
  expect(result.exitCode, result.output).toBe(0);
  return JSON.parse(result.output);
}
async function start(fresh: string[], changes: Partial<GateFile> = {}) {
  await write("gate.json", JSON.stringify({ ...file, ...changes }));
  const history = item("development", { history: true });
  await write("cases.jsonl", history);
  await replay();
  const result = await freeze(["--dir", dir, "--act-above", "0.8"], {
    print() {},
    ask: async () => file.id,
  });
  expect(result.exitCode, result.output).toBe(0);
  await write("cases.jsonl", [history, ...fresh].join("\n"));
  return replay();
}
function terminal(...answers: string[]) {
  const printed: string[] = [];
  return {
    print: (s: string) => printed.push(s),
    ask: async (prompt: string) => {
      printed.push(prompt);
      return answers.shift();
    },
    states: () => printed.filter((s) => s.startsWith("\n--- ")),
    transcript: () => printed.join(""),
  };
}
beforeEach(async () => {
  dir = await mkdtemp(join(process.cwd(), "ratchet-planned-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it("reviews only the frozen sample's missing labels in order, then the next shadow run can promote", async () => {
  const before = await start([
    item("a-first", { group: "customer" }),
    item("b-group", { group: "customer" }),
    item("c-manual"),
    item("d-census", { answer: "direct" }),
    item("e-inferred", { answer: "inferred" }),
    item("f-retry", { text: "a-first" }),
    item("g-fourth"),
    item("h-fifth"),
    item("i-extra"),
  ]);
  expect(before.rollout.acceptance).toMatchObject({
    status: "awaiting-labels",
    unlabelled: 4,
    untrusted: 1,
  });
  const lock = await lockText();
  // A different candidate on disk cannot supply this queue's question or policy.
  await write("gate.json", "invalid candidate");
  const first = terminal("y", "s", "y", "q");
  const result = await run(first, "--sample", "1", "--seed", "9", "--reviewer", "ana");
  expect(result.exitCode, result.output).toBe(0);
  expect(first.states()).toEqual(
    ["a-first", "e-inferred", "g-fourth", "h-fifth"].map((id) => expect.stringContaining(id)),
  );
  expect(first.transcript()).toContain("Eligible?");
  expect(first.transcript()).toContain("Planned sample since the freeze");
  expect(first.transcript()).not.toContain("Sealed holdout");
  expect(first.transcript()).toContain("Within terms");
  expect(first.transcript()).not.toMatch(/private|0\.98|inferred label|confidence|lean|answer was/);
  expect(result.output).toBe("Planned sample for desk: 3 of 5 planned acts labelled.\n");
  const next = terminal("y", "y");
  expect((await run(next)).output).toContain("5 of 5 planned acts labelled");
  expect(next.states()).toEqual([
    expect.stringContaining("e-inferred"),
    expect.stringContaining("h-fifth"),
  ]);
  expect(await lockText()).toBe(lock);
  const all = await ledger().all();
  const reviewed = all.filter((r) => r.outcome?.queue === "planned");
  expect(reviewed).toHaveLength(4);
  expect(reviewed.every((r) => isUnselected(r) && !isHistory(r))).toBe(true);
  expect(reviewed[0]?.outcome?.source).toBe("review:blind:ana");
  expect(all.filter(isHistory).flatMap(labelHistory)).toEqual([]);
  const done = terminal();
  expect((await run(done)).output).toBe("Planned sample for desk: 5 of 5 planned acts labelled.\n");
  expect(done.states()).toEqual([]);
  await write("gate.json", JSON.stringify(parseLock(lock).gate));
  const final = await replay();
  expect(final.rollout).toMatchObject({
    mode: "enforce",
    acceptance: { status: "accepted", sample: before.rollout.acceptance.sample },
  });
  expect((await run(terminal())).exitCode).toBe(2);
});

it("keeps answers immediately, with no running accuracy even when the terminal fails", async () => {
  await start([item("a"), item("b"), item("c")]);
  let answered = 0;
  let persisted = false;
  const result = await run({
    print() {},
    async ask() {
      if (!answered++) return "n";
      persisted = (await ledger().all()).some(
        (r) => r.outcome?.queue === "planned" && r.outcome.truth === false,
      );
      throw new Error("terminal closed");
    },
  });
  expect(persisted).toBe(true);
  expect(result.exitCode).toBe(2);
  expect(result.output).toContain("1 of 5 planned acts labelled");
  expect(result.output).not.toMatch(/wrong|right|lean|matched|correct|earlier|accuracy|bound|%/i);
  const next = terminal("y", "y");
  const again = await run(next);
  expect(again.output).toBe("Planned sample for desk: 3 of 5 planned acts labelled.\n");
  expect(next.states()).toHaveLength(2);
});

it("uses the plan's source filter and its reading of disputed votes", async () => {
  await start([item("a", { answer: "direct" }), item("b")], {
    labels: { sources: ["blind"] },
    plan: { adjudication: "confirm-wrong" },
  });
  const first = terminal("n", "y");
  expect((await run(first, "--reviewer", "ana")).output).toContain("1 of 5");
  expect(first.states()).toHaveLength(2);
  const same = terminal("y");
  expect((await run(same, "--reviewer", "ana")).output).toContain("1 of 5");
  expect(same.states()).toEqual([]);
  const second = terminal("y");
  expect((await run(second, "--reviewer", "ben")).output).toContain("1 of 5");
  expect(second.states()).toHaveLength(1);
  const last = await run(terminal("y"), "--reviewer", "cal");
  expect(last.output).toBe("Planned sample for desk: 2 of 5 planned acts labelled.\n");
});

it("never substitutes a later row for missing state, an invalid checkpoint or a plan that excludes blind answers", async () => {
  await start([item("a"), item("b")], { labels: { sources: ["census"] } });
  const io = terminal("y");
  expect((await run(io)).output).toContain("does not read blind labels");
  expect((await run(io, "--gate", "other")).exitCode).toBe(2);
  for (const flag of ["--adjudicate", "--denied", "--audits", "--nominated"])
    expect((await run(io, flag)).exitCode).toBe(2);
  const text = await lockText();
  await write("gate.lock.json", text.replace('"actAbove": 0.8', '"actAbove": 0.9'));
  expect((await run(io)).output).toContain("Invalid gate lock");
  expect(io.states()).toEqual([]);
});

it("refuses a missing anchor or missing state and never moves the planned boundary", async () => {
  await start([item("a"), item("b")]);
  const io = terminal("y");
  const lines = (await readFile(path("ledger.jsonl"), "utf8")).trim().split("\n");
  await write("ledger.jsonl", lines.slice(1).join("\n"));
  expect((await run(io)).output).toContain("No verified planned sample");
  await write(
    "ledger.jsonl",
    lines
      .map((s) => {
        const event = JSON.parse(s);
        if (event.record?.tags.includes("case:refund:a")) delete event.record.state;
        return JSON.stringify(event);
      })
      .join("\n"),
  );
  expect((await run(io)).output).toContain("keepState");
  expect(io.states()).toEqual([]);
});

it("accepts a numbered rating from the lock, without showing the prediction", async () => {
  await start([item("fresh")], { question: rate("Risk?", ["Low", "High"], { id: "risk" }) });
  const io = terminal("2");
  const result = await review(
    ["--planned", "--lock", path("gate.lock.json"), "--ledger", path("ledger.jsonl")],
    io,
  );
  expect(result.output).toBe("Planned sample for desk: 1 of 5 planned acts labelled.\n");
  expect(io.transcript()).toContain("1. Low\n  2. High");
  expect(io.transcript()).not.toMatch(/0\.92|0\.08/);
  expect((await ledger().all()).at(-1)?.outcome).toMatchObject({
    truth: "High",
    correct: false,
    queue: "planned",
  });
});

it("requires a terminal before reading the lock and gives no cards without a freeze", async () => {
  expect((await review(argv())).output).toContain("interactive terminal");
  const io = terminal();
  expect((await run(io)).output).toContain("gate lock not found");
  expect(io.states()).toHaveLength(0);
});
