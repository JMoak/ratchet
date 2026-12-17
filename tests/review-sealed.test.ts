import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { exactLowerBound } from "../src/acceptance.ts";
import { CASE_SCHEMA } from "../src/cases/case.ts";
import { GATE_SCHEMA, type GateFile } from "../src/cases/files.ts";
import { freeze } from "../src/cli/freeze.ts";
import { type LedgerReport, report } from "../src/cli/report.ts";
import { review } from "../src/cli/review.ts";
import { shadow } from "../src/cli/shadow.ts";
import { Engine } from "../src/engine.ts";
import { isUnselected } from "../src/ledger/calibration.ts";
import { isTargetedLabel, JsonlLedger } from "../src/ledger/ledger.ts";
import { caseTag, HISTORY_TAG, HOLDOUT_TAG, isHoldout } from "../src/ledger/origin.ts";
import { judgeIf, RuleOracle } from "../src/oracles/rules.ts";

let dir: string;
const path = (name: string) => join(dir, name);
const lock = () => readFile(path("gate.lock.json"), "utf8");
const ledger = () => new JsonlLedger(path("ledger.jsonl"));
const oracle = new RuleOracle([judgeIf(/manual/, 0.5), judgeIf(/item/, 0.99)]);
const file: GateFile = {
  schema: GATE_SCHEMA,
  id: "desk",
  task: "refund",
  model: "jev-1",
  question: { kind: "judge", id: "q", prompt: "Approve the request?" },
  state: { entries: [{ name: "item", as: "field", from: "item" }] },
  reversible: true,
  floors: [],
  policy: { actAbove: 0.8 },
  promise: 0.5, // Five acts at 95% confidence.
};

beforeEach(async () => {
  dir = await mkdtemp(join(process.cwd(), "ratchet-sealed-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function item(
  id: string,
  options: {
    group?: string;
    text?: string;
    answer?: "direct" | "inferred";
    split?: "dev" | "fresh";
  } = {},
) {
  const head = {
    schema: CASE_SCHEMA,
    task: file.task,
    id,
    at: options.split === "fresh" ? "2099-01-01" : "2025-01-01",
  };
  const snapshot = JSON.stringify({
    ...head,
    kind: "snapshot",
    group: options.group ?? id,
    ...(options.split === "fresh" ? {} : { split: options.split ?? "holdout" }),
    input: { item: options.text ?? id },
    selection: { kind: "census" },
  });
  if (!options.answer) return snapshot;
  return (
    snapshot +
    "\n" +
    JSON.stringify({
      ...head,
      kind: "answer",
      route: options.answer,
      truth: true,
      source: "desk:private",
      exposed: false,
    })
  );
}

async function replay() {
  const result = await shadow(["--dir", dir, "--live", "--json"], { oracle });
  expect(result.exitCode, result.output).toBe(0);
  return JSON.parse(result.output);
}

async function start(held: string[], fresh: string[] = [], changes: Partial<GateFile> = {}) {
  const dev = item("development", { split: "dev" });
  await writeFile(path("gate.json"), JSON.stringify({ ...file, ...changes }));
  await writeFile(path("cases.jsonl"), dev);
  await writeFile(path("holdout.jsonl"), held.join("\n"));
  await replay();
  const result = await freeze(["--dir", dir, "--act-above", "0.8"], {
    print() {},
    ask: async () => file.id,
  });
  expect(result.exitCode, result.output).toBe(0);
  await writeFile(path("cases.jsonl"), [dev, ...fresh].join("\n"));
  return replay();
}

async function evidence() {
  const result = await report(["--dir", dir, "--json"]);
  expect(result.exitCode, result.output).toBe(0);
  return (JSON.parse(result.output) as LedgerReport).gates[0];
}

async function label(answers: string[], reviewer = "ana") {
  const shown: string[] = [];
  const result = await review(["--dir", dir, "--planned", "--reviewer", reviewer], {
    print: (text) => shown.push(text),
    ask: async (prompt) => {
      shown.push(prompt);
      return answers.shift();
    },
  });
  expect(result.exitCode, result.output).toBe(0);
  expect(result.output).not.toMatch(/wrong|right|correct|lean|matched|accuracy|bound|%|pass|fail/i);
  const cards = shown.filter((s) => s.startsWith("\n--- "));
  const transcript = shown.join("");
  expect(transcript).not.toMatch(
    /private|0\.99|confidence|inferred|verdict|answer was|wrong|correct/i,
  );
  return { cards, transcript, summary: result.output };
}

it("finishes the grader's first eligible sealed acts before the fresh draw, blind across both", async () => {
  await start(
    [
      item("a-first"),
      item("b-group", { group: "a-first" }),
      item("c-manual"),
      item("d-census", { answer: "direct" }),
      item("e-third", { answer: "inferred" }),
      item("f-retry", { text: "a-first" }),
      item("g-fourth"),
      item("h-fifth"),
      item("i-extra"),
    ].reverse(),
    [item("new-b", { split: "fresh" }), item("new-a", { split: "fresh" })],
  );
  const before = await evidence();
  expect(before?.backtest).toMatchObject({
    status: "awaiting-labels",
    unlabelled: 4,
    untrusted: 1,
  });
  const saved = await lock();
  const { cards, transcript, summary } = await label(["y", "y", "y", "y", "y", "s"]);
  expect(cards).toEqual(
    ["a-first", "e-third", "g-fourth", "h-fifth", "new-a", "new-b"].map((id) =>
      expect.stringContaining(id),
    ),
  );
  expect(transcript.match(/Sealed holdout/g)).toHaveLength(1);
  expect(transcript.match(/Planned sample since the freeze/g)).toHaveLength(1);
  expect(transcript).toMatch(
    /Sealed holdout[\s\S]*a-first[\s\S]*h-fifth[\s\S]*Planned sample since the freeze[\s\S]*new-a/,
  );
  expect(cards.every((c) => !/holdout|planned/i.test(c))).toBe(true);
  expect(summary).toBe(
    "Sealed holdout for desk: 5 of 5 planned acts labelled.\nPlanned sample for desk: 1 of 5 planned acts labelled.\n",
  );
  expect(await lock()).toBe(saved);
  const rows = (await ledger().all()).filter((r) => r.outcome?.queue === "planned");
  expect(rows).toHaveLength(5);
  expect(
    rows.every((r) => r.outcome?.source === "review:blind:ana" && !isTargetedLabel(r.outcome)),
  ).toBe(true);
  expect(rows.filter(isHoldout).every((r) => !isUnselected(r))).toBe(true);
  expect(await evidence()).toMatchObject({
    grade: { kind: "backtested", groups: 5, sources: { blind: 4, census: 1 } },
    backtest: { status: "passed", lowerBound: exactLowerBound(5, 5) },
  });
  expect((await label(["y"])).cards).toEqual([expect.stringContaining("new-b")]);
  expect((await replay()).rollout).toMatchObject({
    mode: "shadow",
    acceptance: { status: "collecting", acts: 2 },
  });
});

it("keeps the first sample fixed across a quit and reports its failure only through the grade", async () => {
  await start(
    ["a", "b", "c", "d", "e", "extra"].map((id) => item(id)),
    [item("new", { split: "fresh" })],
  );
  const first = await label(["n", "q"]);
  expect(first.summary).toContain("Sealed holdout for desk: 1 of 5");
  expect(first.transcript).not.toContain("Planned sample since");
  expect((await evidence())?.backtest).toMatchObject({ status: "awaiting-labels", unlabelled: 4 });
  const rest = await label(["y", "y", "y", "y", "q"]);
  expect(rest.cards).toHaveLength(5);
  expect(rest.cards[0]).toContain("item: b");
  expect(rest.cards[4]).toContain("item: new");
  expect((await evidence())?.backtest).toMatchObject({
    status: "failed",
    errors: 1,
    lowerBound: exactLowerBound(4, 5),
  });
});

it("refuses a re-read even when the earlier configuration never acted or labelled", async () => {
  const prior = new Engine({ ledger: ledger(), oracle, keepState: true }).gate({
    id: file.id,
    question: file.question,
    policy: { actAbove: 0.95 },
    evidenceVersion: "earlier",
  });
  await prior.ask("manual", { tags: [caseTag(file.task, "a"), HISTORY_TAG, HOLDOUT_TAG] });
  await start(["a", "b", "c", "d", "e"].map((id) => item(id)));
  expect((await evidence())?.backtest).toMatchObject({ status: "re-read", priorConfigurations: 1 });
  const result = await label(["y"]);
  expect(result.cards).toEqual([]);
  expect(result.summary).toContain("holdout re-read, 1 earlier configuration");
  expect((await ledger().all()).every((r) => !r.outcome)).toBe(true);
  await writeFile(
    path("cases.jsonl"),
    [item("development", { split: "dev" }), item("fresh", { split: "fresh" })].join("\n"),
  );
  await replay();
  const fresh = await label(["y"]);
  expect(fresh.cards).toEqual([expect.stringContaining("item: fresh")]);
  expect(fresh.summary).toContain("holdout re-read");
});

it("reads partial draws under the lock's source and adjudication rules", async () => {
  await start([item("partial", { answer: "direct" })], [], {
    labels: { sources: ["blind"] },
    plan: { adjudication: "confirm-wrong" },
  });
  const first = await label(["n"]);
  expect(first.cards).toHaveLength(1);
  expect(first.summary).toContain("Sealed holdout for desk: 0 of 5");
  expect((await label(["y"])).cards).toEqual([]);
  expect((await label(["y"], "ben")).summary).toContain("Sealed holdout for desk: 0 of 5");
  expect((await label(["y"], "cal")).summary).toContain("Sealed holdout for desk: 1 of 5");
  expect((await label(["y"], "dan")).cards).toEqual([]);
});

it("can still finish the sealed sample after the prospective sample has qualified", async () => {
  const fresh = ["1", "2", "3", "4", "5"].map((id) =>
    item(id, { split: "fresh", answer: "direct" }),
  );
  const result = await start(
    ["a", "b", "c", "d", "e"].map((id) => item(id)),
    fresh,
  );
  expect(result.rollout.mode).toBe("enforce");
  const saved = await lock();
  expect((await label(["y", "y", "y", "y", "y"])).cards).toHaveLength(5);
  expect(await evidence()).toMatchObject({
    grade: { kind: "measured" },
    backtest: { status: "passed" },
  });
  expect(await lock()).toBe(saved);
  const done = await label([]);
  expect(done.cards).toHaveLength(0);
  expect(done.summary.match(/5 of 5 planned acts labelled/g)).toHaveLength(2);
});

it("keeps the sealed queue available after a saved rejection without starting a new phase", async () => {
  const fresh = ["1", "2", "3", "4", "5"].map((id) => item(id, { split: "fresh" }));
  await start([item("held")], fresh);
  await label(["s", "n", "y", "y", "y", "y"]);
  expect((await replay()).rollout.acceptance.status).toBe("rejected");
  const saved = await lock();
  const result = await label(["y"]);
  expect(result.cards).toEqual([expect.stringContaining("item: held")]);
  expect(result.summary).toBe("Sealed holdout for desk: 1 of 5 planned acts labelled.\n");
  expect(await lock()).toBe(saved);
});
