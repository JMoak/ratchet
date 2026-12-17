import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "../src/engine.ts";
import type { Gate } from "../src/gate.ts";
import {
  type FirstAppendStamp,
  hashQuestion,
  hashState,
  JsonlLedger,
  type Ledger,
  MemoryLedger,
} from "../src/ledger/ledger.ts";
import { judgeIf, RuleOracle } from "../src/oracles/rules.ts";
import { hashPolicy } from "../src/policy.ts";
import { judge } from "../src/questions.ts";
import { Rollout, type RolloutCheckpoint } from "../src/rollout.ts";
import type { Oracle } from "../src/types.ts";

const oracle = new RuleOracle([judgeIf(/ok/, 0.99)]);
const instant = "2026-12-17T00:00:00.000Z";
const dated = (at: string): Oracle => ({
  id: oracle.id,
  decide: async (state, questions) =>
    (await oracle.decide(state, questions)).map((d) => ({ ...d, at })),
});
const spec = {
  id: "g",
  question: judge("OK?", { id: "q" }),
  policy: { actAbove: 0.9 },
  evidenceVersion: "1",
  promisedAccuracy: 0.98,
} as const;

function open(
  ledger: Ledger,
  checkpoint?: RolloutCheckpoint,
  backend: Oracle = oracle,
  promisedAccuracy: number = spec.promisedAccuracy,
) {
  return new Engine({ ledger, oracle: backend }).gate({
    ...spec,
    promisedAccuracy,
    rollout: {
      now: () => instant,
      group: { tagPrefix: "s:", maxPerGroup: 1 },
      ...(checkpoint !== undefined ? { checkpoint } : {}),
    },
  });
}

function save(gate: Gate): RolloutCheckpoint {
  const checkpoint = gate.rollout.checkpoint();
  if (!checkpoint) throw new Error("Missing checkpoint");
  return JSON.parse(JSON.stringify(checkpoint)) as RolloutCheckpoint;
}

async function act(gate: Gate, i: number, truth = true) {
  const { recordId } = await gate.ask(`ok${i}`, { tags: [`s:${i}`] });
  await gate.engine.label(recordId, { truth, correct: truth });
  return recordId;
}

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A restart reopens the file and rebuilds its index. An in-memory ledger lives with its owner. */
async function store(kind: "memory" | "jsonl"): Promise<() => Ledger> {
  if (kind === "memory") {
    const ledger = new MemoryLedger();
    return () => ledger;
  }
  const dir = await mkdtemp(join(process.cwd(), "ratchet-restart-"));
  dirs.push(dir);
  return () => new JsonlLedger(join(dir, "ledger.jsonl"));
}

describe.each(["memory", "jsonl"] as const)("rollout from an empty %s ledger", (kind) => {
  it("keeps all 149 planned acts even when the only checkpoint predates the first ask", async () => {
    const ledger = await store(kind);
    const gate = open(ledger());
    await gate.rollout.evaluate();
    const initial = save(gate);
    const ids: string[] = [];
    for (let i = 0; i < 149; i++) ids.push(await act(gate, i));

    const restarted = open(ledger(), initial);
    expect(await restarted.rollout.evaluate()).toMatchObject({
      mode: "enforce",
      acceptance: { status: "accepted", sample: ids },
    });
    const promoted = save(restarted);
    expect(promoted).toMatchObject({ accepted: { from: initial.afterId, sample: ids } });
    const restored = open(ledger(), promoted);
    expect(await restored.rollout.evaluate()).toMatchObject({ mode: "enforce", audits: { n: 0 } });
    expect(save(restored)).toEqual(promoted);

    await restored.engine.label(ids[0] as string, { truth: false, correct: false });
    expect(await open(ledger(), promoted).rollout.evaluate()).toMatchObject({
      mode: "shadow",
      reason: expect.stringContaining("no longer passes"),
    });
  });

  it("keeps a partial sample, rejects it once, and stays rejected after a restart", async () => {
    const ledger = await store(kind);
    // A 50% promise at 95% confidence needs five clean acts.
    const short = (checkpoint?: RolloutCheckpoint, backend: Oracle = oracle) =>
      open(ledger(), checkpoint, backend, 0.5);
    const gate = short(undefined, dated(instant));
    await gate.rollout.evaluate();
    const first = await act(gate, 0, false);
    const second = await act(gate, 1);
    // The clock went backwards. Both the earlier stamp and the tied ones came after the hold.
    const third = await act(short(undefined, dated("1999-01-01T00:00:00.000Z")), 2);
    const resumed = short(save(gate));
    expect((await resumed.rollout.evaluate()).acceptance).toMatchObject({
      status: "collecting",
      acts: 3,
    });
    expect(await resumed.rollout.progress()).toMatchObject({
      phase: "shadow",
      acceptance: { sample: [first, second, third], prefix: { acts: 3, wrong: 1 } },
    });
    await act(resumed, 3);
    await act(resumed, 4);
    const complete = short(save(resumed));
    const result = await complete.rollout.evaluate();
    expect(result.acceptance).toMatchObject({ status: "rejected", errors: 1 });
    const rejected = save(complete);
    expect(rejected).toMatchObject({ mode: "shadow", rejected: true });
    // Even removing the wrong label and completing a later, clean window cannot reopen it.
    await complete.engine.label(first, { truth: true, correct: true });
    await act(complete, 5);
    expect(await short(rejected).rollout.evaluate()).toMatchObject({
      mode: "shadow",
      reason: expect.stringContaining("was rejected"),
    });
  });

  it("refuses an older ledger even if its oracle stamped the row in the future", async () => {
    const older = await store(kind);
    const prior = open(older(), undefined, dated("2099-01-01T00:00:00.000Z"));
    const id = await act(prior, 0);
    const fresh = await store(kind);
    const gate = open(fresh());
    await gate.rollout.evaluate();
    const restored = open(older(), save(gate));
    expect(await restored.rollout.evaluate()).toMatchObject({
      mode: "shadow",
      reason: expect.stringContaining("no verifiable anchor"),
    });
    expect(save(restored).afterId).toBe(id);
    expect((await restored.rollout.evaluate()).acceptance).toMatchObject({ acts: 0 });
  });

  it("adds no decisions or tags and binds only the first target row, even a non-act", async () => {
    const ledger = await store(kind);
    const gate = open(ledger());
    await gate.rollout.evaluate();
    const initial = save(gate);
    expect(await ledger().all()).toEqual([]);
    const other = gate.engine.gate({ ...spec, id: "other" });
    await act(other, 0);
    const { recordId } = await gate.ask("no answer");
    expect(Object.hasOwn(gate.engine.ledger, "append")).toBe(false);
    const first = await act(gate, 1);
    const restart = open(ledger(), initial);
    expect(await restart.rollout.evaluate()).toMatchObject({
      acceptance: { status: "collecting", acts: 1 },
    });
    expect(save(restart)).toEqual(initial);
    const rows = await ledger().all();
    expect(rows.map((r) => r.tags)).toEqual([["s:0"], [], ["s:1"]]);
    expect(rows[1]).toMatchObject({ id: recordId, failedOpen: true });
    expect(rows[2]?.id).toBe(first);
    expect(rows.filter((r) => r.detail?.rolloutStarts).map((r) => r.id)).toEqual([recordId]);
  });

  it("can restart before the first ask and still use the original saved checkpoint", async () => {
    const ledger = await store(kind);
    const gate = open(ledger());
    await gate.rollout.evaluate();
    const checkpoint = save(gate);
    const writer = open(ledger(), checkpoint);
    expect((await writer.rollout.evaluate()).acceptance).toMatchObject({ acts: 0 });
    expect(save(writer)).toEqual(checkpoint);
    await act(writer, 0);
    expect((await open(ledger(), checkpoint).rollout.evaluate()).acceptance).toMatchObject({
      acts: 1,
    });
  });

  it("keeps append intact and writes one compatible witness across repeated evaluations", async () => {
    const ledger = await store(kind);
    const writer = ledger();
    const append = writer.append;
    const gate = open(writer);
    await gate.rollout.evaluate();
    const checkpoint = save(gate);
    if (checkpoint.format !== 3 || !checkpoint.emptyAnchor) throw new Error("Missing nonce");
    await gate.rollout.evaluate();
    expect(save(gate)).toEqual(checkpoint);
    expect(writer.append).toBe(append);
    const id = await act(gate, 1);
    const proof = hashState(JSON.stringify([checkpoint.scopeHash, checkpoint.emptyAnchor, id]));
    const [first] = await ledger().all();
    expect(first?.detail?.rolloutStarts).toEqual([proof]);
  });

  it("refuses the same witness behind a pre-existing target row or on a different id", async () => {
    const source = await store(kind);
    const gate = open(source());
    await gate.rollout.evaluate();
    const checkpoint = save(gate);
    await act(gate, 1);
    const [stamped] = await source().all();
    if (!stamped) throw new Error("Missing act");
    const target = await store(kind);
    await target().append({ ...stamped, id: "old" });
    await target().append(stamped);
    expect(await open(target(), checkpoint).rollout.evaluate()).toMatchObject({
      mode: "shadow",
      reason: expect.stringContaining("no verifiable anchor"),
    });
  });
});

it("binds overlapping gate and question targets independently on a shared ledger", async () => {
  const ledger = new MemoryLedger();
  const gate = open(ledger);
  const options = {
    promisedAccuracy: spec.promisedAccuracy,
    questionId: spec.question.id,
    evidence: {
      version: spec.evidenceVersion,
      questionHash: hashQuestion(spec.question),
      policyHash: hashPolicy(spec.policy),
    },
  };
  const question = new Rollout({ ...options, engine: gate.engine });
  await gate.rollout.evaluate();
  await question.evaluate();
  const checkpoint = question.checkpoint();
  if (!checkpoint) throw new Error("Missing engine checkpoint");
  await act(gate, 1);
  const engine = new Engine({ ledger, oracle });
  const resumed = new Rollout({ ...options, engine, checkpoint });
  expect((await resumed.evaluate()).acceptance).toMatchObject({ acts: 1 });
  expect((await open(ledger, save(gate)).rollout.evaluate()).acceptance).toMatchObject({ acts: 1 });
  expect(ledger.append).toBe(MemoryLedger.prototype.append);
});

it("holds shadow when another file writer got there before the initialized writer", async () => {
  const ledger = await store("jsonl");
  const gate = open(ledger());
  await gate.rollout.evaluate();
  const checkpoint = save(gate);
  await act(open(ledger()), 0);
  await act(gate, 1);
  expect(await open(ledger(), checkpoint).rollout.evaluate()).toMatchObject({
    mode: "shadow",
    reason: expect.stringContaining("no verifiable anchor"),
  });
});

it("does not stamp an older ledger's first row again when it is copied", async () => {
  const prior = open(new MemoryLedger());
  await prior.rollout.evaluate();
  await act(prior, 0);
  const [row] = await prior.engine.ledger.all();
  if (!row) throw new Error("Missing first row");
  const ledger = new MemoryLedger();
  const fresh = open(ledger);
  await fresh.rollout.evaluate();
  await ledger.append(row);
  expect(await ledger.all()).toEqual([row]);
  await act(fresh, 1);
  expect((await ledger.all())[1]?.detail?.rolloutStarts).toBeUndefined();
  expect((await open(ledger, save(fresh)).rollout.evaluate()).reason).toContain(
    "no verifiable anchor",
  );
});

it("restores the planned sample through a custom writer that opts into stamping", async () => {
  // The backing store only sees ordinary writes. Each new writer owns its reservations.
  const store = new MemoryLedger();
  function writer(): Ledger {
    const pending = new Map<string, FirstAppendStamp>();
    return {
      all: () => store.all(),
      label: (id, outcome) => store.label(id, outcome),
      stampFirstAppend(stamp) {
        const current = pending.get(stamp.key);
        if (current) return current.token;
        pending.set(stamp.key, stamp);
        return stamp.token;
      },
      append(original) {
        let row = original;
        for (const stamp of [...pending.values()]) {
          if (!stamp.matches(original)) continue;
          pending.delete(stamp.key);
          row = stamp.apply(row, original);
        }
        return store.append(row);
      },
    };
  }
  const gate = open(Object.freeze(writer()), undefined, oracle, 0.5);
  await gate.rollout.evaluate();
  const checkpoint = save(gate);
  const ids = [await act(gate, 0), await act(gate, 1)];
  const resumed = open(writer(), checkpoint, oracle, 0.5);
  expect((await resumed.rollout.evaluate()).acceptance).toMatchObject({
    status: "collecting",
    acts: 2,
  });
  for (let i = 2; i < 5; i++) ids.push(await act(resumed, i));
  expect(await resumed.rollout.evaluate()).toMatchObject({
    mode: "enforce",
    acceptance: { status: "accepted", sample: ids },
  });
});

it("leaves custom writers alone and cannot resume an unverifiable start", async () => {
  const base = new MemoryLedger();
  const ledger: Ledger = Object.freeze({
    all: base.all.bind(base),
    label: base.label.bind(base),
    append: base.append.bind(base),
  });
  const gate = open(ledger);
  await gate.rollout.evaluate();
  const checkpoint = save(gate);
  expect(checkpoint).not.toHaveProperty("emptyAnchor");
  await act(gate, 1);
  expect(await open(ledger, checkpoint).rollout.evaluate()).toMatchObject({
    mode: "shadow",
    reason: expect.stringContaining("no verifiable anchor"),
  });
});

it("refuses malformed proofs, other scopes and edits to enforce", async () => {
  const ledger = new MemoryLedger();
  const gate = open(ledger);
  await gate.rollout.evaluate();
  const checkpoint = save(gate);
  const id = await act(gate, 1);
  for (const edit of [
    { emptyAnchor: "" },
    { emptyAnchor: 42 },
    { afterId: id },
    { mode: "enforce" },
    { format: 2 },
  ]) {
    const restored = open(ledger, { ...checkpoint, ...edit } as RolloutCheckpoint);
    expect((await restored.rollout.evaluate()).reason).toContain("invalid checkpoint");
  }
  const changed = new Engine({ ledger, oracle }).gate({
    ...spec,
    id: "different",
    rollout: { group: { tagPrefix: "s:", maxPerGroup: 1 }, checkpoint },
  });
  expect((await changed.rollout.evaluate()).reason).toContain("configuration changed");
});

describe.each([1, 2, 3] as const)("legacy format %i with a null anchor", (format) => {
  it("loads only on an empty target and then saves a verifiable boundary", async () => {
    const gate = open(new MemoryLedger());
    await gate.rollout.evaluate();
    const { scopeHash } = save(gate);
    const base = { scopeHash, mode: "shadow", afterId: null } as const;
    const old: RolloutCheckpoint =
      format === 1 ? { ...base, format } : { ...base, format, rejected: false };
    const ledger = new MemoryLedger();
    const loaded = open(ledger, old);
    expect((await loaded.rollout.evaluate()).acceptance).toMatchObject({ acts: 0 });
    const upgraded = save(loaded);
    expect(upgraded).toMatchObject({ format: 3, afterId: null, emptyAnchor: expect.any(String) });
    await act(loaded, 1);
    expect((await open(ledger, upgraded).rollout.evaluate()).acceptance).toMatchObject({ acts: 1 });
    expect(await open(ledger, old).rollout.evaluate()).toMatchObject({
      mode: "shadow",
      reason: expect.stringContaining("no verifiable anchor"),
    });
  });
});
