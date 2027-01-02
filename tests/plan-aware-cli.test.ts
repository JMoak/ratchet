import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePlan } from "../src/acceptance.ts";
import { GATE_SCHEMA, type GateFile } from "../src/cases/files.ts";
import { compileGateFile } from "../src/cases/gatefile.ts";
import { LOCK_SCHEMA, parseLock, serializeLock } from "../src/cases/lock.ts";
import { check } from "../src/cli/check.ts";
import { type LedgerReport, report } from "../src/cli/report.ts";
import { type Trail, trail } from "../src/cli/trail.ts";
import { Engine } from "../src/engine.ts";
import { describeGrade } from "../src/ledger/evidence.ts";
import { MemoryLedger } from "../src/ledger/ledger.ts";
import { caseTag, groupTag, HISTORY_TAG, HOLDOUT_TAG } from "../src/ledger/origin.ts";
import { judgeIf, RuleOracle } from "../src/oracles/rules.ts";
import { judge } from "../src/questions.ts";
import type { Oracle } from "../src/types.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    for (const name of ["ledger.jsonl", "gate.lock.json"])
      await unlink(join(dir, name)).catch(() => {});
    await rmdir(dir);
  }
});
const file: GateFile = {
  schema: GATE_SCHEMA,
  id: "desk",
  task: "refund",
  question: judge("Approve?", { id: "q" }),
  state: { entries: [{ name: "item", as: "field", from: "item" }] },
  reversible: true,
  floors: [],
  policy: { actAbove: 0.9 },
  promise: 0.98,
  model: "vendor/alias",
};
const pin = "vendor/alias-20260917";
const rules = new RuleOracle([judgeIf(/ok/, 0.99)]);
const blind = "review:blind:ana";
const census = "case:census:desk";

async function fixture(changes: Partial<GateFile> = {}, model = pin) {
  const dir = await mkdtemp(join(process.cwd(), ".ratchet-plan-"));
  dirs.push(dir);
  const path = join(dir, "ledger.jsonl");
  const lock = join(dir, "gate.lock.json");
  const ledger = new MemoryLedger();
  const oracle: Oracle = {
    id: "test",
    decide: async (s, qs) => (await rules.decide(s, qs)).map((d) => ({ ...d, model })),
  };
  const engine = new Engine({ oracle, ledger });
  const compiled = compileGateFile({ ...file, ...changes }, { pin });
  const gate = engine.gate(compiled.spec);
  await gate.rollout.evaluate();
  const checkpoint = gate.rollout.checkpoint();
  if (!checkpoint) throw new Error("missing initial checkpoint");
  await writeFile(
    lock,
    serializeLock({
      schema: LOCK_SCHEMA,
      skewedHistory: [],
      gate: compiled.file,
      evidenceVersion: compiled.evidenceVersion,
      frozenAt: "2026-12-01T00:00:00.000Z",
      pin,
      checkpoint,
      approval: {
        selections: [],
        answers: { blind: 0, census: 0, moment: 0, consequence: 0 },
        groupsDeclared: true,
        withoutGroup: 0,
        holdout: 0,
        bar: { method: "manual", rows: 0, sources: { blind: 0, census: 0 } },
      },
    }),
  );
  const plan = resolvePlan(compiled.plan);
  const fromDir = ["--dir", dir];
  const explicit = [path, "--lock", lock];
  async function ask(
    i: number,
    opts: { group?: string; held?: boolean; source?: string; wrong?: boolean } = {},
  ) {
    const tags = [caseTag("refund", String(i)), groupTag(opts.group ?? String(i))];
    if (opts.held) tags.push(HISTORY_TAG, HOLDOUT_TAG);
    const { recordId } = await gate.ask(`ok ${i}`, { tags });
    await engine.label(recordId, {
      truth: !opts.wrong,
      correct: !opts.wrong,
      source: opts.source ?? census,
    });
    return recordId;
  }
  async function read() {
    // One write per snapshot keeps this test independent of per-append filesystem latency.
    const rows = await ledger.all();
    await writeFile(
      path,
      rows.map((record) => `${JSON.stringify({ type: "decision", record })}\n`).join(""),
    );
    const r = await report([...fromDir, "--json", "--exact-bar"]);
    const t = await trail([...explicit, "--last", "1", "--json"]);
    expect(r.exitCode, r.output).toBe(0);
    expect(t.exitCode, t.output).toBe(0);
    const reportData = JSON.parse(r.output) as LedgerReport;
    const trailData = JSON.parse(t.output) as Trail;
    expect(reportData).toMatchObject({ target: plan.target, model: pin, plan });
    expect(trailData).toMatchObject({ target: plan.target, model: pin, plan });
    const result = reportData.gates[0];
    if (!result) throw new Error("missing gate");
    expect(trailData.bars[0]?.grade).toEqual(result.grade);
    expect(trailData.bars[0]?.backtest).toEqual(result.backtest);
    const checked = await check([...fromDir, "--require", "measured"]);
    expect(checked.output).toContain(describeGrade(result.grade));
    return result;
  }
  async function saveBoundary() {
    const controller = new Engine({ oracle, ledger }).gate(compiled.spec).rollout;
    await controller.evaluate();
    const next = controller.checkpoint();
    if (!next) throw new Error("missing new boundary");
    const saved = parseLock(await readFile(lock, "utf8"));
    await writeFile(lock, serializeLock({ ...saved, checkpoint: next }));
    return controller;
  }
  return { engine, gate, path, lock, plan, fromDir, explicit, ask, read, saveBoundary };
}

describe("the same locked plan on every surface", () => {
  it("keeps one session's 149 acts from qualifying under a one-per-group plan", async () => {
    const { gate, path, fromDir, explicit, ask, read } = await fixture();
    for (let i = 0; i < 149; i++) await ask(i, { group: "one-session" });
    expect(await gate.rollout.evaluate()).toMatchObject({
      mode: "shadow",
      acceptance: { status: "collecting", acts: 1 },
    });
    expect((await read()).grade).toMatchObject({ kind: "estimated", n: 149 });
    for (const args of [fromDir, explicit]) {
      expect((await check([...args, "--require", "measured"])).exitCode).toBe(1);
      expect((await check([...args, "--require", "estimated"])).exitCode).toBe(0);
      expect((await check([...args, "--require", "backtested"])).exitCode).toBe(1);
      expect((await report(args)).output).toContain('at most 1 per group (tag prefix "group:")');
      expect((await trail([...args, "--last", "1"])).output).toContain("estimated as of");
    }
    // A positional ledger alone retains its old ungrouped semantics.
    expect(
      (await check([path, "--gate", "desk", "--promise", "0.98", "--require", "measured"]))
        .exitCode,
    ).toBe(0);
    expect((await report([path])).output).toContain("measured as of");
    expect((await trail([path, "--last", "1"])).output).toContain("measured as of");
  });

  it("uses the exact confidence, error budget, group cap and adjudication for the holdout", async () => {
    const { ask, engine, read, plan, fromDir, explicit } = await fixture({
      promise: 0.7,
      plan: { confidence: 0.9, maxErrors: 1, maxPerGroup: 2, adjudication: "confirm-wrong" },
    });
    const wrong = await ask(0, { held: true, wrong: true });
    for (let i = 1; i < plan.sampleSize; i++)
      await ask(i, { held: true, group: String(Math.floor(i / 2)) });
    expect(await read()).toMatchObject({
      grade: { kind: "none" },
      backtest: { status: "awaiting-labels", awaitingAdjudication: 1 },
    });
    await engine.label(wrong, { truth: false, correct: false, source: blind });
    expect(await read()).toMatchObject({
      grade: {
        kind: "backtested",
        groups: Math.ceil(plan.sampleSize / 2),
        errors: 1,
        plan,
        sources: { blind: 1, census: plan.sampleSize - 1 },
      },
      backtest: { status: "passed" },
    });
    expect((await check([...fromDir, "--require", "backtested"])).exitCode).toBe(0);
    expect((await check([...explicit, "--require", "measured"])).exitCode).toBe(1);
    for (const cmd of [report, trail]) {
      expect((await cmd(explicit)).output).toContain("historical evidence, shadow only");
    }
  });

  it("keeps census answers out of both fits, estimates and acceptance under a blind-only lock", async () => {
    const { ask, engine, read, plan, explicit } = await fixture({
      promise: 0.5,
      labels: { sources: ["blind"] },
    });
    const ids = [];
    for (let i = 0; i < 40; i++) ids.push(await ask(i));
    const result = await read();
    expect(result).toMatchObject({
      grade: { kind: "none" },
      unselected: 0,
      exact: { bar: { rows: 0 } },
    });
    expect(result.fittedFrom).toBeUndefined();
    for (const id of ids.slice(0, plan.sampleSize))
      await engine.label(id, { truth: true, correct: true, source: blind });
    expect(await read()).toMatchObject({
      grade: { kind: "measured", plan, sources: { blind: 5 } },
      fitRows: 5,
    });
    expect((await check([...explicit, "--require", "measured"])).exitCode).toBe(0);
  });

  it("uses the recorded model pin, never the requested alias or a different answering model", async () => {
    const { ask, read, fromDir } = await fixture({ promise: 0.5 }, "vendor/other");
    for (let i = 0; i < 5; i++) await ask(i);
    expect((await read()).grade.kind).toBe("none");
    const checked = await check(fromDir);
    expect(checked.exitCode).toBe(1);
    expect(checked.output).toContain("models other than the pinned vendor/alias-20260917");
  });

  it("does not qualify a new freeze on a previous phase's acts, and recovers the accepted phase", async () => {
    const { ask, read, saveBoundary, lock } = await fixture({ promise: 0.5 });
    for (let i = 0; i < 5; i++) await ask(i);
    expect((await read()).grade.kind).toBe("measured");
    const controller = await saveBoundary();
    expect((await read()).grade.kind).toBe("none");
    for (let i = 5; i < 10; i++) await ask(i);
    expect((await read()).grade.kind).toBe("measured");
    // A saved promotion names the sample before its anchor, not acts appended after it.
    const status = await controller.evaluate();
    expect(status.mode).toBe("enforce");
    const checkpoint = controller.checkpoint();
    if (!checkpoint) throw new Error("no promotion checkpoint");
    await writeFile(
      lock,
      serializeLock({ ...parseLock(await readFile(lock, "utf8")), checkpoint }),
    );
    expect((await read()).grade.kind).toBe("measured");
  });

  it("withholds a disputed act from the locked shadow estimate until it is adjudicated", async () => {
    const { ask, read, engine } = await fixture({ plan: { adjudication: "confirm-wrong" } });
    const id = await ask(0, { wrong: true });
    for (let i = 1; i <= 30; i++) await ask(i);
    expect((await read()).grade).toMatchObject({ kind: "estimated", n: 30, accuracy: 1 });
    await engine.label(id, { source: blind, truth: false, correct: false });
    expect((await read()).grade).toMatchObject({ kind: "estimated", n: 31, accuracy: 30 / 31 });
  });

  it("rejects conflicts, malformed and missing explicit locks as usage errors, including via --dir", async () => {
    const { ask, path, lock, fromDir, read } = await fixture({ promise: 0.7 });
    await ask(0);
    await read();
    expect((await check([...fromDir, "--model", "other"])).exitCode).toBe(2);
    expect((await check([...fromDir, "--trust", "case:outcome=blind"])).exitCode).toBe(2);
    expect((await check([...fromDir, "--promise", "0.8"])).exitCode).toBe(2);
    expect((await report([...fromDir, "--gate", "other"])).exitCode).toBe(2);
    expect((await trail([...fromDir, "--target", "0.8"])).exitCode).toBe(2);
    const raw = JSON.parse(await readFile(lock, "utf8"));
    await writeFile(lock, JSON.stringify({ ...raw, pin: "edited" }));
    for (const command of [report, trail, check]) {
      const invalid = await command(fromDir);
      expect(invalid.exitCode).toBe(2);
      expect(invalid.output).toMatch(/checksum mismatch/);
      expect(invalid.output).not.toContain("internal error");
      expect((await command([path, "--lock", `${lock}.missing`])).exitCode).toBe(2);
    }
    await unlink(lock);
    expect((await report(fromDir)).exitCode).toBe(0);
  });
});
