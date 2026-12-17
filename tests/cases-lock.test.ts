import { expect, it, vi } from "vitest";
import { CASE_SCHEMA, type Case, type CaseSnapshot } from "../src/cases/case.ts";
import { GATE_SCHEMA, type GateFile } from "../src/cases/files.ts";
import { compileGateFile } from "../src/cases/gatefile.ts";
import {
  type GateLock,
  gateFromLock,
  LOCK_SCHEMA,
  parseLock,
  serializeLock,
} from "../src/cases/lock.ts";
import { shadowCases } from "../src/cases/run.ts";
import { Engine } from "../src/engine.ts";
import { MemoryLedger } from "../src/ledger/ledger.ts";
import { caseTagOf, isHistory, isHoldout } from "../src/ledger/origin.ts";
import { judgeIf, RuleOracle } from "../src/oracles/rules.ts";
import { judge } from "../src/questions.ts";
import type { Oracle } from "../src/types.ts";

const file: GateFile = {
  schema: GATE_SCHEMA,
  id: "desk",
  task: "desk",
  model: "vendor/alias",
  question: judge("Approve?", { id: "q" }),
  state: { entries: [{ name: "item", as: "field", from: "item" }] },
  reversible: true,
  floors: [],
  policy: { actAbove: 0.9 },
  promise: 0.5,
};
const pin = "vendor/alias-20260917";
const frozenAt = "2026-05-10T02:00:00.000Z";
const rules = new RuleOracle([judgeIf(/item/, 0.99)]);
const named = (model: string): Oracle => ({
  id: "test",
  decide: async (s, qs) => (await rules.decide(s, qs)).map((d) => ({ ...d, model })),
});
const oracle = named(pin);
async function initial(ledger: MemoryLedger): Promise<GateLock> {
  const compiled = compileGateFile(file, { pin });
  const gate = new Engine({ oracle, ledger }).gate(compiled.spec);
  await gate.rollout.evaluate();
  const checkpoint = gate.rollout.checkpoint();
  if (!checkpoint) throw new Error("no checkpoint");
  return {
    schema: LOCK_SCHEMA,
    gate: file,
    evidenceVersion: compiled.evidenceVersion,
    frozenAt,
    pin,
    checkpoint,
    approval: {
      approvedBy: "A",
      selections: [{ kind: "random", cases: 1, fitRows: 0 }],
      answers: { blind: 0, census: 1, moment: 0, consequence: 0 },
      groupsDeclared: false,
      withoutGroup: 1,
      holdout: 0,
      bar: { method: "manual", rows: 0, sources: { blind: 0, census: 0 } },
    },
  };
}

function example(id: string, extra: Partial<CaseSnapshot> = {}): Case {
  const head = { schema: CASE_SCHEMA, task: "desk", id } as const;
  return {
    task: "desk",
    id,
    snapshot: {
      ...head,
      kind: "snapshot",
      input: { item: id },
      at: frozenAt,
      selection: { kind: "census" },
      ...extra,
    },
    answers: [
      {
        ...head,
        kind: "answer",
        at: frozenAt,
        truth: true,
        route: "direct",
        source: "desk:staff",
        exposed: false,
      },
    ],
    observations: [],
  };
}

it("round trips a lock as text or data and refuses changes even outside the evidence hash", async () => {
  const lock = await initial(new MemoryLedger());
  const text = serializeLock(lock);
  expect(parseLock(text)).toEqual(lock);
  const data = JSON.parse(text);
  expect(parseLock(data)).toEqual(lock);
  expect(() => parseLock({ ...data, gate: { ...file, reversible: false } })).toThrow(
    /evidenceVersion/,
  );
  for (const edit of [
    { schema: "ratchet.lock/2" },
    { evidenceVersion: "another" },
    { pin: "another" },
    { gate: { ...file, policy: { actAbove: 0.7 } } },
    { gate: { ...file, promise: 0.7 } },
    { approval: { ...lock.approval, approvedBy: "other" } },
    { frozenAt: "2026-05-09T02:00:00.000Z" },
    { frozenAt: "bad date" },
    { checkpoint: { ...lock.checkpoint, afterId: "bad" } },
    { checkpoint: { ...lock.checkpoint, mode: "enforce" } },
    { approval: null },
    { extra: true },
  ])
    expect(() => parseLock({ ...data, ...edit })).toThrow();
  expect(() =>
    gateFromLock(new Engine({ oracle }), { ...lock, gate: { ...file, reversible: false } }),
  ).toThrow();
});

it("reads a pre-exact Wilson lock with its original checksum and validates both fitted methods", () => {
  // Captured with the previous writer. Recomputing the checksum here would hide a format break.
  const legacy = {
    schema: "ratchet.lock/1",
    gate: file,
    evidenceVersion: "47eb8805c1f2cba8",
    frozenAt,
    pin,
    approval: {
      approvedBy: "A",
      selections: [{ kind: "random", cases: 30, fitRows: 30 }],
      answers: { blind: 0, census: 30, moment: 0, consequence: 0 },
      groupsDeclared: false,
      withoutGroup: 30,
      holdout: 0,
      bar: { method: "fitted", rows: 30, sources: { blind: 0, census: 30 } },
    },
    checkpoint: {
      format: 3,
      mode: "shadow",
      scopeHash: "d63303bda8a0060d",
      rejected: false,
      afterId: "dev-30",
    },
    checksum: "a2df65b8f2708f17",
  };
  const lock = parseLock(legacy);
  expect(lock.approval.bar.method).toBe("fitted");
  const { approval } = lock;
  const bar = { ...approval.bar, method: "exact" as const };
  const exact = { ...lock, approval: { ...approval, bar } };
  expect(parseLock(serializeLock(exact))).toEqual(exact);
  expect(() => parseLock({ ...legacy, approval: exact.approval })).toThrow(/checksum/);
  for (const method of ["manual", "unknown"])
    expect(() =>
      parseLock({ ...legacy, approval: { ...approval, bar: { ...bar, method } } }),
    ).toThrow(/approval/);
  expect(() =>
    parseLock({
      ...legacy,
      approval: {
        ...approval,
        selections: [{ kind: "random", cases: 30, fitRows: 0 }],
        bar: { method: "exact", rows: 0, sources: { blind: 0, census: 0 } },
      },
    }),
  ).toThrow(/approval/);
});

it("keeps undated history out, seals even future-dated holdouts and orders them before fresh evidence", async () => {
  const ledger = new MemoryLedger();
  const lock = await initial(ledger);
  const cases = [
    example("later", { at: "2026-05-11" }),
    example("undated", { at: null }),
    example("old", { split: "dev", at: "2026-05-10T02:59:59+01:00" }),
    example("still-held", { split: "holdout", at: "2026-05-12" }),
    example("on-time"),
    example("first-held", { split: "holdout", at: "2026-05-08" }),
    ...Array.from({ length: 10 }, (_, i) => example(`held-${i}`, { split: "holdout", at: null })),
  ];
  const result = await shadowCases({ oracle, ledger, lock, cases });
  expect(result.skippedHistory).toBe(2);
  expect(result.stages.holdout.asked).toBe(12);
  expect(result.stages.prospective.asked).toBe(2);
  expect(result.rollout).toMatchObject({
    mode: "shadow",
    acceptance: { status: "collecting", acts: 2 },
  });
  const rows = await ledger.all();
  expect(rows.slice(0, 12).every((r) => isHistory(r) && isHoldout(r))).toBe(true);
  expect(rows.slice(-2).every((r) => !isHistory(r) && !isHoldout(r))).toBe(true);
  expect(rows.slice(0, 2).map(caseTagOf)).toEqual(["case:desk:first-held", "case:desk:still-held"]);
  expect(rows.slice(-2).map(caseTagOf)).toEqual(["case:desk:on-time", "case:desk:later"]);
});

it("can finish a matching development row after freeze without replaying history", async () => {
  const ledger = new MemoryLedger();
  const c = example("late", { at: null, split: "dev" });
  await shadowCases({ ledger, oracle, gate: file, cases: [{ ...c, answers: [] }] });
  const lock = await initial(ledger);
  const options = { ledger, oracle, lock, cases: [c, example("never-asked", { at: null })] };
  const result = await shadowCases(options);
  expect(result.stages.development).toMatchObject({ asked: 0, repaired: 1, labels: { census: 1 } });
  expect(result.skippedHistory).toBe(2);
  expect(result.rollout?.acceptance).toMatchObject({ acts: 0 });
  expect((await shadowCases(options)).stages.development.repaired).toBe(0);
  const rows = await ledger.all();
  expect(rows).toHaveLength(1);
  expect(rows[0]?.outcome?.source).toBe("case:census:desk:staff");
});

it("reserves the first append even when interrupted, promotes on five groups and verifies the sample in the application", async () => {
  // Different ledger instances across the freeze and first replay, as when reopening a file.
  const lock = parseLock(serializeLock(await initial(new MemoryLedger())));
  const ledger = new MemoryLedger();
  const cases = Array.from({ length: 6 }, (_, i) =>
    example(String(i), { group: String(Math.max(1, i)) }),
  );
  const label = vi.spyOn(ledger, "label").mockRejectedValueOnce(new Error("interrupted"));
  await expect(shadowCases({ ledger, lock, oracle, cases })).rejects.toThrow("interrupted");
  label.mockRestore();
  expect((await ledger.all())[0]?.detail?.rolloutStarts).toHaveLength(1);
  const partial = await shadowCases({ ledger, lock, oracle, cases, limit: 4 });
  expect(partial.stages.prospective).toMatchObject({ asked: 4, repaired: 1 });
  expect(partial.rollout?.acceptance).toMatchObject({ status: "collecting", acts: 4 });
  const done = await shadowCases({ ledger, lock, oracle, cases });
  expect(done.rollout).toMatchObject({
    mode: "enforce",
    grade: { kind: "measured" },
    acceptance: { status: "accepted" },
  });
  if (!done.checkpoint) throw new Error("no checkpoint");
  const promoted = parseLock(serializeLock({ ...lock, checkpoint: done.checkpoint }));
  const after = await shadowCases({
    ledger,
    lock: promoted,
    oracle,
    cases: [...cases, example("more")],
  });
  expect(after.rollout?.mode).toBe("enforce");
  expect(after.stages.prospective).toMatchObject({ asked: 1, already: 6 });
  expect((await ledger.all()).every((r) => r.mode === "shadow" && r.action === "review")).toBe(
    true,
  );

  const { gate, project } = gateFromLock(new Engine({ oracle, ledger, mode: "enforce" }), promoted);
  expect(gate.spec.rollout?.evidence?.model).toBe(pin);
  expect(gate.mode).toBe("shadow");
  expect((await gate.rollout.evaluate()).mode).toBe("enforce");
  expect((await gate.ask(project({ item: "another" }))).action).toBe("act");
  const elsewhere = gateFromLock(new Engine({ oracle }), promoted);
  expect((await elsewhere.gate.rollout.evaluate()).mode).toBe("shadow");
});

it("detects provider drift, even though the requested alias did not change", async () => {
  const ledger = new MemoryLedger();
  const lock = await initial(ledger);
  const result = await shadowCases({
    ledger,
    lock,
    oracle: named("vendor/alias-20261001"),
    cases: Array.from({ length: 5 }, (_, i) => example(String(i))),
  });
  expect(result.rollout).toMatchObject({
    mode: "shadow",
    reason: expect.stringContaining("pinned model"),
  });
});
