import { describe, expect, it } from "vitest";
import { Engine } from "../src/engine.ts";
import { gradeOf } from "../src/ledger/evidence.ts";
import { MemoryLedger } from "../src/ledger/ledger.ts";
import { groupTag } from "../src/ledger/origin.ts";
import { judgeIf, RuleOracle } from "../src/oracles/rules.ts";
import { judge } from "../src/questions.ts";

const PROMISE = 0.98;
const PLAN = { target: PROMISE, group: { tagPrefix: "group:", maxPerGroup: 1 } } as const;

/** A gate whose rollout is first evaluated on an empty ledger, then 149 clean labelled acts. */
async function emptyStart() {
  const ledger = new MemoryLedger();
  const engine = new Engine({ ledger, oracle: new RuleOracle([judgeIf(/ok/, 0.99)]) });
  const gate = engine.gate({
    id: "g",
    question: judge("OK?", { id: "q" }),
    policy: { actAbove: 0.9 },
    evidenceVersion: "1",
    promisedAccuracy: PROMISE,
    rollout: { group: PLAN.group },
  });
  await gate.rollout.evaluate();
  const checkpoint = gate.rollout.checkpoint();
  if (checkpoint === undefined) throw new Error("the rollout gave no checkpoint");
  for (let i = 0; i < 149; i++) {
    const asked = await gate.ask(`ok ${i}`, { tags: [groupTag(`c${i}`)] });
    await engine.label(asked.recordId, { truth: true, correct: true, source: "review:blind" });
  }
  return { rows: await ledger.all(), checkpoint };
}

describe("a reader grades an empty-start checkpoint only where Rollout would honour it", () => {
  it("measured on the ledger the phase began on, whose first row carries the witness", async () => {
    const { rows, checkpoint } = await emptyStart();
    expect(checkpoint).toMatchObject({ afterId: null, mode: "shadow" });
    expect("emptyAnchor" in checkpoint).toBe(true);
    const grade = gradeOf(rows, { plan: PLAN, checkpoint, gateHistory: rows });
    expect(grade.kind).toBe("measured");
  });

  it("not measured on another ledger of the same gate: its first row has no witness", async () => {
    const here = await emptyStart();
    const elsewhere = await emptyStart();
    // Same gate, same configuration, 149 clean acts, and a checkpoint that began somewhere else.
    const grade = gradeOf(elsewhere.rows, {
      plan: PLAN,
      checkpoint: here.checkpoint,
      gateHistory: elsewhere.rows,
    });
    expect(grade.kind).not.toBe("measured");
    // Without any checkpoint the ledger-only reading is unchanged.
    expect(gradeOf(elsewhere.rows, { plan: PLAN }).kind).toBe("measured");
  });

  it("not measured when the checkpoint has no nonce at all and rows already exist", async () => {
    const { rows, checkpoint } = await emptyStart();
    if (checkpoint.format !== 3) throw new Error("expected a format 3 checkpoint");
    const { emptyAnchor: _nonce, ...bare } = checkpoint;
    const grade = gradeOf(rows, { plan: PLAN, checkpoint: bare, gateHistory: rows });
    expect(grade.kind).not.toBe("measured");
  });
});
