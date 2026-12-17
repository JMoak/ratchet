/**
 * Review that neither loses nor skews evidence (docs/design/cases.md, "Fixes this design needs
 * from the existing processes"). Five defects, each with a test that fails on the code before:
 *
 * 1. answers were held in memory and written once, when the session ended;
 * 2. the uniform draw lost the rows a targeted queue (`--denied`) had labelled first;
 * 3. a label did not record its queue, so a row labelled only because a targeted queue chose it
 *    read as an unselected row (invariant 5);
 * 4. `ratchet review` took its answers from a pipe;
 * 5. a grade refused `consequence` when it was read and `unregistered` only by type.
 *
 * And the pattern that must not move: a census label on every row with a blind review of the
 * denials (keywork, the agent hook) reads exactly as it did.
 */
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildReport, checkGate, groupGates, replayGate } from "../src/cli/main.ts";
import { type ReviewIo, review } from "../src/cli/review.ts";
import { Engine } from "../src/engine.ts";
import { exactBarFor, fitActBar, gateEvidence } from "../src/ledger/bars.ts";
import {
  isUnselected,
  memberCorrelation,
  scoredForAct,
  scoredFromLedger,
  scoredWithTruth,
  targetedOnly,
} from "../src/ledger/calibration.ts";
import { panelFromLedger } from "../src/ledger/dependence.ts";
import { describeGrade, gradeOf } from "../src/ledger/evidence.ts";
import { actRows } from "../src/ledger/exact-bar.ts";
import {
  type DecisionRecord,
  inheritOutcome,
  isTargetedLabel,
  JsonlLedger,
  labelHistory,
  type MemberRecord,
  MemoryLedger,
  type Outcome,
  parseJsonlLedger,
  REVIEW_QUEUES,
  TARGETED_QUEUES,
} from "../src/ledger/ledger.ts";
import { SELECTION_TARGETED_TAG, SELECTION_UNKNOWN_TAG } from "../src/ledger/origin.ts";
import { buildProfile } from "../src/ledger/profile.ts";
import { judge, judgeVerdictFrom } from "../src/questions.ts";
import type { JudgeQuestion, Oracle } from "../src/types.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempLedger(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ratchet-review-queues-"));
  dirs.push(dir);
  return join(dir, "ledger.jsonl");
}

/** p(yes) by state: 0.9 unless the table says otherwise. */
const tableOracle = (table: Readonly<Record<string, number>> = {}): Oracle => ({
  id: "table",
  async decide(state, qs) {
    return qs.map((q) => ({
      verdict: judgeVerdictFrom(q as JudgeQuestion, table[state] ?? 0.9),
      oracle: "table",
      model: "table-1",
      latencyMs: 0,
      cost: 0,
      at: "2026-12-17T00:00:00.000Z",
    }));
  },
});

const QUESTION = judge("Would a careful developer approve this call?", { id: "ok" });

/** A shadow gate "tool" over a JSONL ledger that keeps its states, one row per state. */
async function toolLedger(states: readonly string[]) {
  const path = await tempLedger();
  const engine = new Engine({
    oracle: tableOracle(),
    ledger: new JsonlLedger(path),
    keepState: true,
  });
  const gate = engine.gate({ id: "tool", question: QUESTION, policy: { actAbove: 0.8 } });
  const ids: Record<string, string> = {};
  for (const s of states) ids[s] = (await gate.ask(s)).recordId;
  const label = (state: string, truth: boolean, source: string) =>
    engine.label(ids[state] as string, { correct: truth, truth, source });
  return { path, ids, engine, label };
}

interface Scripted extends ReviewIo {
  readonly printed: string[];
  readonly prompts: string[];
}

/**
 * A scripted terminal. `failAt` makes the n-th question throw, as a terminal that died would;
 * `beforeAsk` runs before each question is answered, to look at the ledger mid-session.
 */
function scripted(
  answers: readonly string[],
  opts: { readonly failAt?: number; readonly beforeAsk?: () => Promise<void> } = {},
): Scripted {
  const queue = [...answers];
  const io: Scripted = {
    printed: [],
    prompts: [],
    print: (text) => {
      io.printed.push(text);
    },
    ask: async (prompt) => {
      io.prompts.push(prompt);
      if (io.prompts.length === opts.failAt) throw new Error("the terminal went away");
      await opts.beforeAsk?.();
      return queue.shift();
    },
  };
  return io;
}

/** The states shown, in the order the session showed them. */
const shown = (io: Scripted): string[] =>
  io.printed.flatMap((t) => {
    const m = /^\n--- \d+ of \d+ ---\n([\s\S]*)\n$/.exec(t);
    return m ? [m[1] as string] : [];
  });

const read = async (path: string): Promise<readonly DecisionRecord[]> =>
  new JsonlLedger(path).all();

const byState = (rows: readonly DecisionRecord[]): Map<string, DecisionRecord> =>
  new Map(rows.map((r) => [r.state ?? "", r]));

const outcomeLines = async (path: string): Promise<number> =>
  (await readFile(path, "utf8")).split("\n").filter((l) => l.includes('"type":"outcome"')).length;

// ---------------------------------------------------------------------------------------------
// 1. Write-through
// ---------------------------------------------------------------------------------------------

describe("review writes each answer as it is given", () => {
  it("keeps every answer given before the terminal fails", async () => {
    const { path } = await toolLedger(["a", "b", "c", "d"]);
    const io = scripted(["y", "n"], { failAt: 3 });

    const result = await review([path, "--gate", "tool", "--seed", "5"], io);

    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("stopped by an error (the terminal went away)");
    expect(result.output).toContain("the 2 answers given before it are in the ledger");
    expect(result.output).toContain("Recorded 2 blind labels for tool (seed 5).");
    const rows = byState(await read(path));
    const [first, second, third, fourth] = shown(io);
    expect(shown(io)).toHaveLength(3);
    expect(rows.get(first as string)?.outcome).toMatchObject({
      truth: true,
      source: "review:blind",
    });
    expect(rows.get(second as string)?.outcome).toMatchObject({ truth: false });
    expect(rows.get(third as string)?.outcome).toBeUndefined();
    expect(fourth).toBeUndefined();
    expect([...rows.values()].filter((r) => r.outcome !== undefined)).toHaveLength(2);
  });

  it("has written answer k before question k + 1 is asked", async () => {
    const { path } = await toolLedger(["a", "b", "c", "d"]);
    const onDisk: number[] = [];
    const io = scripted(["y", "n", "s", "y"], {
      beforeAsk: async () => {
        onDisk.push(await outcomeLines(path));
      },
    });

    const result = await review([path, "--gate", "tool", "--seed", "5"], io);

    // The third answer was a skip, which records nothing.
    expect(onDisk).toEqual([0, 1, 2, 2]);
    expect(await outcomeLines(path)).toBe(3);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("Recorded 3 blind labels for tool (seed 5).");
  });

  it("stays blind: nothing about the model or an earlier label is shown before the summary", async () => {
    const { path, label } = await toolLedger(["a", "b", "c"]);
    await label("a", false, "keywork:person");
    const io = scripted(["y", "y", "q"]);

    const result = await review([path, "--gate", "tool", "--seed", "2"], io);

    const session = `${io.printed.join("")}${io.prompts.join("")}`;
    expect(session).not.toMatch(/0\.\d|lean|matched|earlier|keywork|truth|wrong|right/i);
    // What the session held back is in the summary, and q kept both answers.
    expect(result.output).toContain("Recorded 2 blind labels for tool (seed 2).");
    expect(result.output).toContain("matched the model's lean on 2 of 2");
    expect(await outcomeLines(path)).toBe(3);
  });

  it("labels a battery's members with their combined row, and nothing of a battery cut short", async () => {
    const path = await tempLedger();
    const engine = new Engine({
      oracle: tableOracle(),
      ledger: new JsonlLedger(path),
      keepState: true,
    });
    const gate = engine.gate({
      id: "mod",
      question: [
        judge("Is the post spam?", { id: "spam" }),
        judge("Is it abusive?", { id: "abuse" }),
      ],
      policy: { actAbove: 0.9, goIsYes: false },
      combine: "any",
    });
    await gate.ask("post: one");
    await gate.ask("post: two");
    const onDisk: number[] = [];
    // Two questions a battery; the second battery's second question never gets its answer.
    const io = scripted(["y", "n", "n"], {
      failAt: 4,
      beforeAsk: async () => {
        onDisk.push(await outcomeLines(path));
      },
    });

    const result = await review([path, "--gate", "mod", "--seed", "1"], io);

    // The first battery's three labels (combined, spam, abuse) land together, after its last answer.
    expect(onDisk).toEqual([0, 0, 3]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("the 1 answer given before it is in the ledger");
    const rows = await read(path);
    const [done, cut] = shown(io);
    const labelsOf = (state: string | undefined) =>
      Object.fromEntries(
        rows
          .filter((r) => r.state === state)
          .map((r) => [r.combined === true ? "battery" : r.questionId, r.outcome]),
      );
    expect(labelsOf(done)).toMatchObject({
      battery: { truth: true, queue: "uniform", memberTruths: { spam: true, abuse: false } },
      spam: { truth: true, queue: "uniform" },
      abuse: { truth: false, queue: "uniform" },
    });
    expect(labelsOf(cut)).toEqual({ battery: undefined, spam: undefined, abuse: undefined });
  });
});

// ---------------------------------------------------------------------------------------------
// 3 (first half). A label knows its queue
// ---------------------------------------------------------------------------------------------

describe("a label records the queue it came through", () => {
  it("names the queues, and which of them are targeted", () => {
    expect(REVIEW_QUEUES).toEqual([
      "uniform",
      "denied",
      "audit",
      "adjudicate",
      "planned",
      "nominated",
    ]);
    expect(TARGETED_QUEUES).toEqual(["denied", "nominated"]);
    const at = "2026-12-17T00:00:00.000Z";
    for (const queue of REVIEW_QUEUES) {
      expect(isTargetedLabel({ queue }), queue).toBe(queue === "denied" || queue === "nominated");
    }
    // No queue recorded: as every label before queues. One that cannot be read: targeted.
    const unqueued: Outcome = { at, correct: true };
    expect(isTargetedLabel(unqueued)).toBe(false);
    expect(isTargetedLabel({ queue: "priority" as never })).toBe(true);
    expect(isTargetedLabel({ queue: 3 as never })).toBe(true);
  });

  it("review stamps uniform, denied and adjudicate, and history and a JSONL round trip keep them", async () => {
    const { path, label } = await toolLedger(["a", "b", "c"]);
    await label("a", false, "keywork:person");
    await label("b", false, "keywork:person");

    // Both denials await a second review; Ben gives a its vote and skips b.
    const ben = scripted(["y", "s"]);
    await review([path, "--gate", "tool", "--adjudicate", "--reviewer", "ben"], ben);
    expect(shown(ben)).toEqual(["a", "b"]);
    // The denied queue holds b alone: a's latest label is a review.
    const ana = scripted(["n"]);
    await review([path, "--gate", "tool", "--denied", "--reviewer", "ana"], ana);
    expect(shown(ana)).toEqual(["b"]);
    // The uniform draw holds b, which only a targeted queue reviewed, and c; a has had its turn.
    const cy = scripted(["y", "y"]);
    await review([path, "--gate", "tool", "--seed", "1", "--reviewer", "cy"], cy);
    expect(new Set(shown(cy))).toEqual(new Set(["b", "c"]));

    const expected = {
      a: [
        ["keywork:person", undefined],
        ["review:blind:ben", "adjudicate"],
      ],
      b: [
        ["keywork:person", undefined],
        ["review:blind:ana", "denied"],
        ["review:blind:cy", "uniform"],
      ],
      c: [["review:blind:cy", "uniform"]],
    };
    const histories = (rows: readonly DecisionRecord[]) =>
      Object.fromEntries(
        rows.map((r) => [r.state, labelHistory(r).map((o) => [o.source, o.queue])]),
      );
    expect(histories(await read(path))).toEqual(expected);
    expect(histories(parseJsonlLedger(await readFile(path, "utf8")))).toEqual(expected);
    // A label that came through no review queue records none, on the row or on disk.
    const first = labelHistory(byState(await read(path)).get("a") as DecisionRecord)[0];
    expect(first).not.toHaveProperty("queue");
    expect(await readFile(path, "utf8")).toContain('"source":"review:blind:ana","queue":"denied"');
  });

  it("review stamps audit on the blind-audit queue", async () => {
    const path = await tempLedger();
    const engine = new Engine({
      oracle: tableOracle(),
      ledger: new JsonlLedger(path),
      keepState: true,
      mode: "enforce",
      auditRate: 0.5,
      seed: 3,
    });
    const gate = engine.gate({ id: "tool", question: QUESTION, policy: { actAbove: 0.8 } });
    for (let i = 0; i < 12; i++) await gate.ask(`call ${i}`);
    const audits = (await read(path)).filter((r) => r.tags.includes("audit"));
    expect(audits.length).toBeGreaterThan(0);

    await review([path, "--gate", "tool", "--audits"], scripted(audits.map(() => "y")));

    const after = await read(path);
    expect(after.filter((r) => r.outcome?.queue === "audit").map((r) => r.id)).toEqual(
      audits.map((r) => r.id),
    );
    expect(after.filter((r) => r.outcome !== undefined)).toHaveLength(audits.length);
  });

  it("a battery member inherits its battery's queue, and none where the battery's label has none", async () => {
    const ledger = new MemoryLedger();
    const engine = new Engine({ oracle: tableOracle(), ledger });
    const gate = engine.gate({
      id: "mod",
      question: [
        judge("Is the post spam?", { id: "spam" }),
        judge("Is it abusive?", { id: "abuse" }),
      ],
      policy: { actAbove: 0.9, goIsYes: false },
      combine: "any",
    });
    const asked = await gate.ask("post: one");
    await engine.label(asked.recordId, {
      correct: true,
      truth: true,
      source: "review:blind:ana",
      queue: "nominated",
    });
    const rows = await ledger.all();
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.outcome?.queue)).toEqual(["nominated", "nominated", "nominated"]);
    const combined = rows.find((r) => r.combined === true) as DecisionRecord;
    const member = rows.find((r) => r.combined !== true) as DecisionRecord;
    const plain: Outcome = { at: "2026-12-17T00:00:00.000Z", correct: true, truth: true };
    expect(inheritOutcome(combined, member, plain)).not.toHaveProperty("queue");
  });
});

// ---------------------------------------------------------------------------------------------
// 2. The uniform draw keeps its population
// ---------------------------------------------------------------------------------------------

describe("the uniform draw keeps the rows a targeted queue labelled first", () => {
  const STATES = ["a", "b", "c", "d", "e", "f"];

  /** Every row answered in the moment; c and e were denied. Then every denial reviewed blind. */
  async function deniedFirst() {
    const fixture = await toolLedger(STATES);
    for (const s of STATES) await fixture.label(s, s !== "c" && s !== "e", "keywork:person");
    const denied = scripted(["y", "n"]);
    const result = await review([fixture.path, "--gate", "tool", "--denied"], denied);
    expect(shown(denied)).toEqual(["c", "e"]);
    expect(result.output).toContain("Recorded 2 blind labels for tool (every denial).");
    return fixture;
  }

  it("draws from every row after --denied, the reviewed denials among them", async () => {
    const { path } = await deniedFirst();
    const io = scripted(Array(6).fill("s"));

    await review([path, "--gate", "tool", "--seed", "4", "--sample", "10"], io);

    // Before: "4 of 4 unreviewed rows", a draw uniform over the rows nobody had denied.
    expect(io.printed.join("")).toContain("Blind review of tool: 6 of 6 unreviewed rows, seed 4.");
    expect(new Set(shown(io))).toEqual(new Set(STATES));
  });

  it("asks a reviewed denial again when it is drawn, and then lets it leave the draw", async () => {
    const { path } = await deniedFirst();

    await review(
      [path, "--gate", "tool", "--seed", "4", "--sample", "10"],
      scripted(Array(6).fill("y")),
    );

    const rows = byState(await read(path));
    expect(labelHistory(rows.get("c") as DecisionRecord).map((o) => o.queue)).toEqual([
      undefined,
      "denied",
      "uniform",
    ]);
    expect(rows.get("c")?.outcome).toMatchObject({
      truth: true,
      note: "replaced review:blind label truth=true",
    });
    const again = await review([path, "--gate", "tool", "--seed", "4"], scripted([]));
    expect(again.exitCode).toBe(2);
    expect(again.output).toContain("no unreviewed judge rows");
  });

  it("does not put a reviewed denial back in the denied queue", async () => {
    const { path } = await deniedFirst();
    const again = await review([path, "--gate", "tool", "--denied"], scripted([]));
    expect(again.exitCode).toBe(2);
    expect(again.output).toContain("no unreviewed denials");
  });

  it("takes a row out of the draw for any untargeted review, and for one with no queue recorded", async () => {
    const { path, ids, engine } = await toolLedger(STATES);
    const label = (state: string, extra: Partial<Outcome>) =>
      engine.label(ids[state] as string, { correct: true, truth: true, ...extra });
    await label("a", { source: "review:blind" }); // as every ledger before queues
    await label("b", { source: "review:blind:ana", queue: "uniform" });
    await label("c", { source: "review:blind:ana", queue: "audit" });
    await label("d", { source: "review:blind:ana", queue: "nominated" }); // targeted: stays
    await label("e", { source: "keywork:person" }); // not a review: stays
    // f is unlabelled: stays.
    const io = scripted(Array(6).fill("s"));

    await review([path, "--gate", "tool", "--seed", "9", "--sample", "10"], io);

    expect(io.printed.join("")).toContain("3 of 3 unreviewed rows");
    expect(new Set(shown(io))).toEqual(new Set(["d", "e", "f"]));
  });
});

// ---------------------------------------------------------------------------------------------
// 3 (second half). Targeted labels do not make a row unselected
// ---------------------------------------------------------------------------------------------

const AT = "2026-12-17T00:00:00.000Z";
const BLIND = "review:blind:ana";
const CENSUS = "keywork:person";

/** One member's answer on a compound row. */
const member = (key: string, pYes: number): MemberRecord => ({
  key,
  oracle: key,
  model: `${key}-1`,
  verdict: { kind: "judge", questionId: "q", pYes, confidence: Math.max(pYes, 1 - pYes) },
  cost: 0,
  latencyMs: 0,
});

/** A shadow act of gate "g" at p(yes) 0.86 to 0.95, unlabelled, with two members recorded. */
function act(i: number, extra: Partial<DecisionRecord> = {}): DecisionRecord {
  const p = 0.86 + (i % 10) / 100;
  return {
    id: `r${i}`,
    at: AT,
    gateId: "g",
    requestId: `req${i}`,
    questionId: "q",
    kind: "judge",
    prompt: "ok?",
    questionHash: "0123456789abcdef",
    policyHash: "fedcba9876543210",
    stateHash: `s${i}`,
    trustedHash: `s${i}`,
    untrusted: [],
    oracle: "o",
    model: "m-1",
    strategy: "single",
    verdict: { kind: "judge", questionId: "q", pYes: p, confidence: p },
    go: p,
    confidence: p,
    agreement: 1,
    // The first member is right on every row, the second on three in four.
    members: [member("a", 0.9), member("b", i % 4 === 0 ? 0.2 : 0.8)],
    soft: "act",
    action: "review",
    mode: "shadow",
    cost: 0,
    latencyMs: 0,
    failedOpen: false,
    tags: [],
    ...extra,
  };
}

const label = (source: string | undefined, extra: Partial<Outcome> = {}): Outcome => ({
  at: AT,
  correct: true,
  truth: true,
  ...(source !== undefined ? { source } : {}),
  ...extra,
});

/** `n` acts, each carrying the labels `labelsOf` gives it, attached as a ledger attaches them. */
async function ledgerOf(
  n: number,
  labelsOf: (i: number) => readonly Outcome[],
  extra: (i: number) => Partial<DecisionRecord> = () => ({}),
): Promise<readonly DecisionRecord[]> {
  const ledger = new MemoryLedger();
  for (let i = 0; i < n; i++) {
    await ledger.append(act(i, extra(i)));
    for (const o of labelsOf(i)) await ledger.label(`r${i}`, o);
  }
  return ledger.all();
}

/** The same rows as a ledger written before queues were recorded would hold them. */
const withoutQueues = (rows: readonly DecisionRecord[]): DecisionRecord[] =>
  rows.map((r) => {
    const strip = ({ queue: _queue, ...rest }: Outcome): Outcome => rest;
    const { outcome, labels, ...rest } = r;
    return {
      ...rest,
      ...(outcome !== undefined ? { outcome: strip(outcome) } : {}),
      ...(labels !== undefined ? { labels: labels.map(strip) } : {}),
    };
  });

const LEVERS = { target: 0.9, minSupport: 30, minEstimated: 30 } as const;

/** Every reader that decides "unselected", on one set of rows of gate "g". */
function readers(rows: readonly DecisionRecord[], model = "m-1") {
  const groups = groupGates(rows);
  const report = buildReport("l", rows, { target: 0.9, exact: {} }).gates[0];
  const check = checkGate(groups, { gate: "g", promise: 0.9, minRows: 30, window: 500 });
  const replay = replayGate(groups, { gate: "g", actAbove: 0.9 });
  return {
    unselectedRows: rows.filter((r) => isUnselected(r)).length,
    scored: scoredFromLedger(rows, { unselectedOnly: true }),
    scoredAll: scoredFromLedger(rows),
    forAct: scoredForAct(rows, { unselectedOnly: true }),
    forActAll: scoredForAct(rows),
    withTruth: scoredWithTruth(rows, { unselectedOnly: true }),
    withTruthAll: scoredWithTruth(rows),
    actRows: actRows(rows, { unselectedOnly: true }),
    bar: fitActBar(rows, LEVERS),
    exact: exactBarFor(rows, LEVERS),
    grade: gradeOf(rows),
    evidence: gateEvidence(rows, { levers: LEVERS }),
    correlation: memberCorrelation(rows, { unselectedOnly: true }),
    correlationAll: memberCorrelation(rows),
    panel: panelFromLedger(rows, { unselectedOnly: true }),
    profile: buildProfile(rows, { model, kind: "judge" }, { ledgers: ["l"] }),
    report,
    check: { pass: check.pass, acted: check.acted, ece: check.ece, failures: check.failures },
    replay: { labelled: replay.labelled, unselected: replay.unselected },
  };
}

describe("a row labelled only through a targeted queue is not an unselected row", () => {
  it("reads a census the usual way, so the refusals below are not vacuous", async () => {
    const r = readers(await ledgerOf(40, () => [label(CENSUS)]));
    expect(r.unselectedRows).toBe(40);
    expect(r.scored).toHaveLength(40);
    expect(r.bar).toMatchObject({ fittedFrom: "unselected", fitRows: 40 });
    expect(r.bar.fitted?.n).toBe(40);
    expect(r.exact.bar.rows).toBe(40);
    expect(r.grade).toMatchObject({ kind: "estimated", n: 40, accuracy: 1 });
    expect(r.correlation.n).toBe(40);
    expect(r.panel.rows).toHaveLength(40);
    expect(r.profile?.from.rows).toBe(40);
    expect(r.report).toMatchObject({ labelled: 40, unselected: 40, fittedFrom: "unselected" });
    expect(r.check.acted.n).toBe(40);
    expect(r.check.pass).toBe(true);
    expect(r.replay.unselected).toBeUndefined(); // every labelled row is unselected
  });

  for (const queue of TARGETED_QUEUES) {
    it(`fits no bar and grades nothing on labels that all came through ${queue}, and says why`, async () => {
      // Only the rows the queue chose were ever labelled: the gate's first act was not one.
      const rows = await ledgerOf(41, (i) => (i === 0 ? [] : [label(BLIND, { queue })]));
      const r = readers(rows);

      for (const row of rows.slice(1)) {
        expect(targetedOnly(row)).toBe(true);
        expect(isUnselected(row)).toBe(false);
      }
      // No scorer reads them: not as unselected rows, and not in the biased "all" fallback.
      expect(r.scored).toEqual([]);
      expect(r.scoredAll).toEqual([]);
      expect(r.forAct).toEqual([]);
      expect(r.forActAll).toEqual([]);
      expect(r.withTruth).toEqual([]);
      expect(r.withTruthAll).toEqual([]);
      expect(r.actRows).toEqual([]);
      expect(r.correlation.n).toBe(0);
      expect(r.correlationAll.n).toBe(0);
      expect(r.panel.rows).toEqual([]);
      // So no bar, by either fit, and no profile.
      expect(r.bar).toEqual({});
      expect(r.exact.bar.bar).toBeUndefined();
      expect(r.exact.bar.rows).toBe(0);
      expect(r.evidence.bar).toEqual({});
      expect(r.profile).toBeUndefined();
      // And no grade, with the reason.
      expect(r.grade).toMatchObject({ kind: "none", labelled: 40, unselected: 0, targeted: 40 });
      expect(r.evidence.grade.kind).toBe("none");
      const why = describeGrade(r.grade);
      expect(why).toContain("0 labelled unselected rows; estimated needs 30");
      expect(why).toContain(
        "40 labelled rows were reviewed only through a targeted queue (denied or nominated)",
      );
      expect(why).toContain("review a uniform sample (ratchet review with no queue flag)");
      expect(why).not.toContain("chosen by the oracle's own confidence");
      // The commands say the same.
      expect(r.report).toMatchObject({ labelled: 0, unselected: 0, grade: { kind: "none" } });
      expect(r.report?.fitted).toBeUndefined();
      expect(r.check.pass).toBe(false);
      expect(r.check.acted.n).toBe(0);
      expect(r.check.failures.join(" ")).toContain("requires estimated evidence, has none");
      expect(r.replay.labelled.recorded.rows).toBe(40);
      expect(r.replay.unselected?.recorded.rows).toBe(0);
    });
  }

  it("the same rows with no queue recorded read as they always did", async () => {
    const targeted = await ledgerOf(40, () => [label(BLIND, { queue: "denied" })]);
    const r = readers(withoutQueues(targeted));
    expect(r.unselectedRows).toBe(40);
    expect(r.grade).toMatchObject({ kind: "estimated", n: 40 });
    expect(r.bar).toMatchObject({ fittedFrom: "unselected", fitRows: 40 });
  });

  it("an engine's own report reads the same predicate", async () => {
    const ledger = new MemoryLedger();
    const engine = new Engine({ oracle: tableOracle(), ledger });
    const gate = engine.gate({ id: "tool", question: QUESTION, policy: { actAbove: 0.8 } });
    for (let i = 0; i < 40; i++) {
      const asked = await gate.ask(`call ${i}`);
      await engine.label(asked.recordId, {
        correct: true,
        truth: true,
        source: BLIND,
        queue: "nominated",
      });
    }
    const report = await engine.gateReport("tool");
    expect(report).toMatchObject({
      labelled: 0,
      unselected: 0,
      grade: { kind: "none", targeted: 40 },
    });
    expect(report.fitted).toBeUndefined();
    expect(report.fittedFrom).toBeUndefined();
  });

  it("counts a row once any admitted label reached it by an untargeted route", async () => {
    const census = label(CENSUS);
    const cases: Record<string, readonly Outcome[]> = {
      "census, then the denial reviewed": [census, label(BLIND, { queue: "denied" })],
      "denial reviewed, then a census answer": [label(BLIND, { queue: "denied" }), census],
      "denial reviewed, then drawn uniformly": [
        label(BLIND, { queue: "denied" }),
        label("review:blind:ben", { queue: "uniform" }),
      ],
      "nominated, then audited": [
        label(BLIND, { queue: "nominated" }),
        label(BLIND, { queue: "audit" }),
      ],
      "an unsourced label, then nominated": [
        label(undefined),
        label(BLIND, { queue: "nominated" }),
      ],
      "a planned act": [label(BLIND, { queue: "planned" })],
      adjudicated: [label(BLIND, { queue: "adjudicate" })],
    };
    for (const [name, labels] of Object.entries(cases)) {
      const [row] = await ledgerOf(1, () => labels);
      expect(isUnselected(row as DecisionRecord), name).toBe(true);
      expect(targetedOnly(row as DecisionRecord), name).toBe(false);
      // Which label is read does not change: the latest.
      expect(
        scoredFromLedger([row as DecisionRecord], { unselectedOnly: true }),
        name,
      ).toHaveLength(1);
    }
  });

  it("does not count a row whose untargeted labels the filter does not admit", async () => {
    const cases: Record<string, readonly Outcome[]> = {
      "a revert, then the denial reviewed": [
        label("reverted:git", { correct: false, truth: false }),
        label(BLIND, { queue: "denied" }),
      ],
      "an unregistered source, then nominated": [
        label("team:qa"),
        label(BLIND, { queue: "nominated" }),
      ],
      "an answer given after the model's, then the denial reviewed": [
        label("desk:assisted"),
        label(BLIND, { queue: "denied" }),
      ],
      "denied, then nominated": [
        label(BLIND, { queue: "denied" }),
        label("review:blind:ben", { queue: "nominated" }),
      ],
      "a queue this version cannot read": [label(BLIND, { queue: "priority" as never })],
    };
    for (const [name, labels] of Object.entries(cases)) {
      const [row] = await ledgerOf(1, () => labels);
      expect(isUnselected(row as DecisionRecord), name).toBe(false);
      expect(targetedOnly(row as DecisionRecord), name).toBe(true);
      expect(scoredFromLedger([row as DecisionRecord]), name).toEqual([]);
    }
    // The filter decides: read with moment labels admitted, the assisted answer is a route.
    const [assisted] = await ledgerOf(1, () => [
      label("desk:assisted"),
      label(BLIND, { queue: "denied" }),
    ]);
    const counted = { sources: ["blind", "census", "moment", "unknown"] as const };
    expect(targetedOnly(assisted as DecisionRecord, counted)).toBe(false);
    expect(isUnselected(assisted as DecisionRecord, counted)).toBe(true);
    expect(scoredFromLedger([assisted as DecisionRecord], counted)).toHaveLength(1);
  });

  it("leaves an unlabelled row, and a row awaiting adjudication, as they were", async () => {
    const [unlabelled] = await ledgerOf(1, () => []);
    expect(targetedOnly(unlabelled as DecisionRecord)).toBe(false);
    expect(isUnselected(unlabelled as DecisionRecord)).toBe(true);
    // As `adjudicateRows` leaves a disputed row: its history kept, no label to read.
    const [labelled] = await ledgerOf(1, () => [
      label(BLIND, { queue: "denied", correct: false, truth: false }),
      label("review:blind:ben", { queue: "denied" }),
    ]);
    const { outcome: _disputed, ...awaiting } = labelled as DecisionRecord;
    expect(awaiting.labels).toHaveLength(2);
    expect(targetedOnly(awaiting)).toBe(false);
    expect(isUnselected(awaiting)).toBe(true);
  });

  it("a mixed ledger fits and grades on the rows an untargeted route reached, and no others", async () => {
    // 35 census rows; 25 more that only a referee's disagreement put forward, all "wrong".
    const rows = await ledgerOf(60, (i) =>
      i < 35
        ? [label(CENSUS)]
        : [label(BLIND, { queue: "nominated", correct: false, truth: false })],
    );
    const r = readers(rows);
    expect(r.grade).toMatchObject({ kind: "estimated", n: 35, accuracy: 1 });
    expect(r.bar).toMatchObject({ fittedFrom: "unselected", fitRows: 35 });
    expect(r.report).toMatchObject({ labelled: 35, unselected: 35, accuracy: 1 });
    // Too few census rows for an estimate: the nominated ones do not fill the gap, or the fallback.
    const thin = readers(rows.slice(15));
    expect(thin.grade).toMatchObject({ kind: "none", labelled: 45, unselected: 20, targeted: 25 });
    expect(thin.bar).toEqual({ fittedFrom: "all", fitRows: 20 });
  });

  it("a row replayed from a selected case is not unselected either", async () => {
    for (const tag of [SELECTION_TARGETED_TAG, SELECTION_UNKNOWN_TAG]) {
      const rows = await ledgerOf(
        40,
        () => [label("case:census:helpdesk")],
        () => ({ tags: ["case:refunds:1", tag] }),
      );
      expect(
        rows.filter((r) => isUnselected(r)),
        tag,
      ).toHaveLength(0);
      expect(scoredFromLedger(rows, { unselectedOnly: true }), tag).toEqual([]);
      const grade = gradeOf(rows);
      expect(grade, tag).toMatchObject({ kind: "none", labelled: 40, unselected: 0 });
      expect(describeGrade(grade), tag).toContain(
        "40 labelled rows were replayed from cases whose selection is targeted or unknown",
      );
      expect(describeGrade(grade), tag).not.toContain("chosen by the oracle's own confidence");
    }
    // A census or a random draw carries no selection tag, and history alone is no selection.
    const census = await ledgerOf(
      40,
      () => [label("case:census:helpdesk")],
      () => ({ tags: ["case:refunds:1", "origin:history", "split:dev"] }),
    );
    expect(gradeOf(census)).toMatchObject({ kind: "estimated", n: 40 });
  });

  it("a targeted-only row drawn by the uniform review becomes an unselected row", async () => {
    const { path, label: write } = await toolLedger(["a", "b"]);
    // A revert says acting on "a" was wrong: a consequence, which no fit reads.
    await write("a", false, "reverted:git");
    await review([path, "--gate", "tool", "--denied"], scripted(["y"]));
    const reviewed = byState(await read(path)).get("a") as DecisionRecord;
    expect(reviewed.outcome).toMatchObject({
      source: "review:blind",
      queue: "denied",
      truth: true,
    });
    expect(isUnselected(reviewed)).toBe(false);

    await review([path, "--gate", "tool", "--seed", "1"], scripted(["y", "y"]));

    const again = byState(await read(path)).get("a") as DecisionRecord;
    expect(labelHistory(again).map((o) => o.queue)).toEqual([undefined, "denied", "uniform"]);
    expect(isUnselected(again)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// The pattern that must not move
// ---------------------------------------------------------------------------------------------

describe("a census with the denials reviewed blind reads exactly as before", () => {
  /**
   * 60 calls through a real gate, each answered in the moment, one in five denied; then every
   * denial reviewed blind through `ratchet review --denied`. Built once: the rows are read back
   * before the file goes.
   */
  let built: Promise<readonly DecisionRecord[]> | undefined;
  const keywork = (): Promise<readonly DecisionRecord[]> => {
    built ??= (async () => {
      const states = Array.from({ length: 60 }, (_, i) => `call ${i}`);
      const table = Object.fromEntries(states.map((s, i) => [s, 0.82 + (i % 9) / 50]));
      const memory = new MemoryLedger();
      const engine = new Engine({ oracle: tableOracle(table), ledger: memory, keepState: true });
      const gate = engine.gate({ id: "g", question: QUESTION, policy: { actAbove: 0.8 } });
      for (const [i, s] of states.entries()) {
        const asked = await gate.ask(s);
        const truth = i % 5 !== 0;
        await engine.label(asked.recordId, { correct: truth, truth, source: CENSUS });
      }
      // The same ledger as a file, in one write: decisions, then the labels given so far.
      const path = await tempLedger();
      const lines = (await memory.all()).flatMap((r) => {
        const { outcome: _latest, labels: _history, ...record } = r;
        return [
          JSON.stringify({ type: "decision", record }),
          ...labelHistory(r).map((o) => JSON.stringify({ type: "outcome", id: r.id, outcome: o })),
        ];
      });
      await writeFile(path, `${lines.join("\n")}\n`);
      // The blind review overturns every third denial: the person had judged the moment.
      const denials = states.filter((_, i) => i % 5 === 0);
      const io = scripted(denials.map((_, k) => (k % 3 === 0 ? "y" : "n")));
      const result = await review([path, "--gate", "g", "--denied", "--reviewer", "ana"], io);
      expect(result.output).toContain("Recorded 12 blind labels for g (every denial).");
      return read(path);
    })();
    return built;
  };

  it("every reader gives the same answer with the queue recorded as without it", async () => {
    const rows = await keywork();
    const reviewed = rows.filter((r) => r.outcome?.queue === "denied");
    expect(reviewed).toHaveLength(12);
    for (const r of reviewed) {
      expect(labelHistory(r).map((o) => [o.source, o.queue])).toEqual([
        [CENSUS, undefined],
        [BLIND, "denied"],
      ]);
    }
    const before = withoutQueues(rows);
    expect(before.some((r) => r.outcome?.queue !== undefined)).toBe(false);

    const now = readers(rows, "table-1");
    expect(now).toEqual(readers(before, "table-1"));
    expect(now.profile?.from.rows).toBe(60);
    // And it is evidence, read through the latest label: the four overturned denials read right.
    expect(now.unselectedRows).toBe(60);
    expect(now.scored).toHaveLength(60);
    expect(now.scored.filter((s) => !s.correct)).toHaveLength(8);
    expect(now.grade).toMatchObject({
      kind: "estimated",
      n: 60,
      sources: { blind: 12, census: 48 },
    });
    expect(now.report).toMatchObject({ labelled: 60, unselected: 60 });
    for (const r of rows)
      expect(isUnselected(r)).toBe(isUnselected(withoutQueues([r])[0] as DecisionRecord));
  });

  it("read through blind labels alone, the reviewed denials are a targeted sample and are refused", async () => {
    const rows = await keywork();
    const blind = { sources: ["blind"] as const };
    expect(rows.filter((r) => isUnselected(r, blind))).toHaveLength(0);
    expect(gradeOf(rows, { ...blind, minEstimated: 10 })).toMatchObject({
      kind: "none",
      labelled: 12,
      unselected: 0,
      targeted: 12,
    });
    // Before, twelve denials stood in for the gate.
    expect(gradeOf(withoutQueues(rows), { ...blind, minEstimated: 10 })).toMatchObject({
      kind: "estimated",
      n: 12,
    });
  });
});

// ---------------------------------------------------------------------------------------------
// 4. Review needs a terminal
// ---------------------------------------------------------------------------------------------

describe("review needs a terminal", () => {
  it("refuses without one before it reads the ledger, and says why", async () => {
    const { path } = await toolLedger(["a"]);
    for (const ledger of [path, join(dirname(path), "no-such-ledger.jsonl")]) {
      const result = await review([ledger, "--gate", "tool"]);
      expect(result.exitCode).toBe(2);
      expect(result.output).toContain("review needs an interactive terminal on stdin");
      expect(result.output).toContain("a blind label is a person's answer");
      expect(result.output).toContain("cannot be told from a script's");
    }
    expect(await outcomeLines(path)).toBe(0);
  });

  it("the binary refuses answers on a pipe: exit 2, the reason on stderr, nothing written", async () => {
    const { path } = await toolLedger(["a", "b", "c"]);
    const before = await readFile(path, "utf8");
    // The binary is TypeScript, so it runs under Bun: this process when it is Bun, else `bun`.
    const bun = process.versions.bun !== undefined ? process.execPath : "bun";

    const child = spawnSync(
      bun,
      [join(ROOT, "bin", "ratchet.ts"), "review", path, "--gate", "tool", "--seed", "1"],
      { cwd: ROOT, input: "y\ny\ny\n", encoding: "utf8", timeout: 60_000 },
    );

    expect(child.error).toBeUndefined();
    expect(child.status).toBe(2);
    expect(child.stderr).toContain("review needs an interactive terminal on stdin");
    expect(child.stderr).toContain("a blind label is a person's answer");
    // No card was shown, no question asked, and the ledger is byte for byte what it was.
    expect(child.stdout).toBe("");
    expect(await readFile(path, "utf8")).toBe(before);
  }, 90_000);
});

// ---------------------------------------------------------------------------------------------
// 5. A grade refuses unregistered labels when it is read
// ---------------------------------------------------------------------------------------------

describe("gradeOf refuses a class no plan can read, at runtime as by type", () => {
  it("refuses unregistered with what to do, as it refuses consequence", async () => {
    const rows = await ledgerOf(40, () => [label("team:qa")]);
    // A caller driven by JSON is not typed.
    const fromJson = JSON.parse('{"sources":["unregistered"]}') as { sources: never };
    expect(() => gradeOf(rows, fromJson)).toThrow(
      "unregistered labels never grade a gate: register their source in labelTrust",
    );
    expect(() => gradeOf(rows, { sources: ["blind", "unregistered"] as never })).toThrow(
      /register their source/,
    );
    expect(() => gradeOf(rows, { sources: ["consequence"] as never })).toThrow(
      "consequence labels never grade a gate",
    );
    // Registered, the same labels grade the gate under the class they were given.
    expect(gradeOf(rows)).toMatchObject({ kind: "none", labelled: 0 });
    const trust = new Map([["team:qa", "blind" as const]]);
    expect(gradeOf(rows, { trust })).toMatchObject({ kind: "estimated", n: 40 });
  });
});
