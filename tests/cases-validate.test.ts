import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CASE_SCHEMA,
  type CaseAnswer,
  type CaseEvent,
  type CaseInput,
  type CaseSnapshot,
  foldCases,
} from "../src/cases/case.ts";
import { GATE_SCHEMA, type GateFile } from "../src/cases/files.ts";
import { compileGateFile, parseGateFile } from "../src/cases/gatefile.ts";
import { validateGate } from "../src/cases/validate.ts";
import { pick, rate } from "../src/questions.ts";

const plan = { name: "plan", as: "field", from: "plan" } as const;
const floor = {
  id: "free",
  on: "plan",
  when: { op: "eq", value: "free" },
  action: "review",
  why: "Check free accounts.",
} as const;
const file = {
  schema: GATE_SCHEMA,
  id: "desk",
  task: "refund.approve",
  question: { kind: "judge", id: "eligible", prompt: "Approve?" },
  state: { entries: [plan] },
  floors: [floor],
  reversible: true,
  policy: { actAbove: 0.9 },
  promise: 0.95,
} as const satisfies GateFile;
const gate = compileGateFile(file);

function snapshot(id: string, input: CaseInput): CaseSnapshot {
  return {
    schema: CASE_SCHEMA,
    kind: "snapshot",
    task: file.task,
    id,
    at: null,
    input,
    selection: { kind: "census" },
  };
}

function answer(
  id: string,
  truth: boolean | string,
  route: CaseAnswer["route"] = "direct",
  exposed: CaseAnswer["exposed"] = false,
): CaseAnswer {
  return {
    schema: CASE_SCHEMA,
    kind: "answer",
    task: file.task,
    id,
    at: null,
    truth,
    route,
    exposed,
    source: "desk:agent",
  };
}

describe("floor support", () => {
  const events: CaseEvent[] = [
    snapshot("1", { plan: "free" }),
    answer("1", false),
    answer("1", true, "review"),
    answer("1", false, "outcome"),
    snapshot("2", { plan: "free" }),
    answer("2", true, "review", true),
    snapshot("3", { plan: "free" }),
    answer("3", true, "inferred"),
    snapshot("4", { plan: "free" }),
    answer("4", false, "review"),
    answer("4", true, "review"),
    snapshot("5", { plan: "free" }),
    answer("5", false),
    snapshot("6", { plan: "paid" }),
    answer("6", false),
    snapshot("7", { plan: "free" }),
  ];

  it("counts overlapping floors separately, once per case, and only the best admitted human answer", () => {
    const compiled = compileGateFile({
      ...file,
      floors: [
        floor,
        { ...floor, id: "free-again", action: "refuse" },
        { ...floor, id: "unused", when: { op: "missing" } },
      ],
    });
    const result = validateGate(compiled, foldCases(events));
    expect(result.errors).toEqual([]);
    for (const f of result.floors.slice(0, 2)) {
      expect(f).toMatchObject({ fired: 6, answered: 3, answers: { true: 2, false: 1 } });
    }
    expect(result.oracleCases).toBe(1);
    expect(result.entries[0]?.answered).toBe(4);
    expect(result.warnings).toEqual([
      expect.stringMatching(/free.*mostly acted.*2 of 3/),
      expect.stringMatching(/free-again.*mostly acted/),
      expect.stringMatching(/unused.*never fires/),
    ]);
  });

  it("uses the declared sources and go side, and does not call a tie a majority", () => {
    const cases = foldCases(events);
    const census = compileGateFile({
      ...file,
      labels: { sources: ["census"] },
      policy: { actAbove: 0.9, goIsYes: false },
    });
    const result = validateGate(census, cases);
    expect(result.floors[0]).toMatchObject({ answered: 2, answers: { false: 2 } });
    expect(result.warnings.join(" ")).toContain("mostly acted");
    const blind = compileGateFile({ ...file, labels: { sources: ["blind"] } });
    expect(validateGate(blind, cases).floors[0]).toMatchObject({
      answered: 2,
      answers: { true: 2 },
    });
    const tie = validateGate(
      gate,
      foldCases([
        snapshot("a", { plan: "free" }),
        answer("a", true),
        snapshot("b", { plan: "free" }),
        answer("b", false),
      ]),
    );
    expect(tie.warnings).toEqual([]);
  });

  it("counts review floors that still need a soft refusal decision and the automatic one-way-door floor", () => {
    const cases = foldCases(events);
    const refuseBelow = { actAbove: 0.9, refuseBelow: 0.1 };
    expect(validateGate(compileGateFile({ ...file, policy: refuseBelow }), cases).oracleCases).toBe(
      7,
    );
    expect(
      validateGate(
        compileGateFile({ ...file, policy: refuseBelow, floors: [{ ...floor, action: "refuse" }] }),
        cases,
      ).oracleCases,
    ).toBe(1);
    const irreversible = validateGate(compileGateFile({ ...file, reversible: false }), cases);
    expect(irreversible.oracleCases).toBe(0);
    expect(irreversible.floors[1]).toMatchObject({ id: "oneWayDoor", fired: 7 });
  });

  it("reports the actual choices for pick and rate, which have no yes side", () => {
    for (const q of [
      pick("Route?", ["ok", "__proto__"], { id: "pick" }),
      rate("Rate?", ["ok", "__proto__"], { id: "rate" }),
    ]) {
      const result = validateGate(
        compileGateFile({ ...file, question: q }),
        foldCases([
          snapshot("a", { plan: "free" }),
          answer("a", "__proto__"),
          snapshot("b", { plan: "free" }),
          answer("b", "ok"),
          snapshot("c", { plan: "free" }),
          answer("c", true),
          snapshot("d", { plan: "free" }),
          answer("d", "absent"),
        ]),
      );
      expect(result.floors[0]).toMatchObject({
        fired: 4,
        answered: 2,
        answers: { ["__proto__"]: 1, ok: 1 },
      });
      expect(result.invalidTruths).toBe(2);
      expect(result.errors.join(" ")).toContain(q.kind === "rate" ? "a level" : "an option");
      expect(result.warnings).toEqual([]);
    }
  });
});

describe("entry leakage diagnostics", () => {
  const compiled = compileGateFile({ ...file, floors: [] });
  function sample(n: number, value: (i: number, yes: boolean) => string | null, yesCount = n / 2) {
    const events: CaseEvent[] = [];
    for (let i = 0; i < n; i++) {
      const yes = i < yesCount;
      events.push(snapshot(String(i), { plan: value(i, yes) }), answer(String(i), yes));
    }
    return foldCases(events);
  }

  it("requires 30 answers and 95% accuracy, including the boundary", () => {
    const perfect = (_: number, yes: boolean) => String(yes);
    expect(validateGate(compiled, sample(29, perfect)).warnings).toEqual([]);
    expect(validateGate(compiled, sample(30, perfect)).warnings.join(" ")).toContain(
      "known at decision time",
    );
    for (const errors of [2, 3]) {
      const cases = sample(40, (i, yes) => String(i < errors ? !yes : yes));
      const result = validateGate(compiled, cases);
      expect(result.entries[0]).toMatchObject({ predicted: 40 - errors, predictive: errors === 2 });
    }
  });

  it("does not mistake unique ids or a constant in a skewed sample for a predictor", () => {
    const ids = validateGate(
      compiled,
      sample(50, (i) => `id-${i}`),
    );
    expect(ids.entries[0]?.predicted).toBe(0);
    expect(ids.warnings).toEqual([]);
    expect(
      validateGate(
        compiled,
        sample(100, () => "pro", 95),
      ).warnings,
    ).toEqual([]);
    expect(
      validateGate(
        compiled,
        sample(40, () => "pro", 40),
      ).warnings,
    ).toEqual([]);
  });

  it("uses the rendered digest for prediction and the raw operand for presence", () => {
    const c = compileGateFile({
      ...file,
      floors: [],
      state: { entries: [{ ...plan, as: "digest", op: "present" }] },
    });
    const result = validateGate(
      c,
      sample(40, (i, yes) => (yes ? `ref-${i}` : null)),
    );
    expect(result.entries[0]).toMatchObject({
      predicted: 40,
      filled: 20,
      predictive: true,
      filledOnlyFor: "true",
    });
    expect(result.warnings).toHaveLength(2);
  });

  it("warns at 95% of filled values on one outcome, but not below it or on too few values", () => {
    for (const exceptions of [1, 2]) {
      const cases = sample(60, (i, yes) =>
        (yes ? i < 20 - exceptions : i < 30 + exceptions) ? `note ${i}` : "",
      );
      const result = validateGate(compiled, cases);
      expect(result.entries[0]?.filled).toBe(20);
      expect(result.entries[0]?.filledOnlyFor).toBe(exceptions === 1 ? "true" : undefined);
      expect(result.warnings.length).toBe(exceptions === 1 ? 1 : 0);
    }
    expect(
      validateGate(
        compiled,
        sample(20, (i) => (i < 4 ? "note" : null)),
      ).warnings,
    ).toEqual([]);
  });
});

describe("development evidence", () => {
  it("counts errors even on excluded answers and failed projections, limiting examples", () => {
    const events: CaseEvent[] = [];
    for (let i = 0; i < 8; i++) {
      events.push(
        snapshot(`bad-${i}`, { status: "approved" }),
        answer(`bad-${i}`, "yes", "inferred"),
      );
    }
    const result = validateGate(gate, foldCases(events));
    expect(result).toMatchObject({
      cases: 8,
      projectionErrors: 8,
      invalidTruths: 8,
      projected: 0,
      oracleCases: 0,
      missingInputs: ["plan"],
      unusedInputs: ["status"],
    });
    expect(result.errors.join(" ")).toMatch(
      /No case has input "plan".*Projection failed for 8.*bad-0.*a boolean/,
    );
    expect(result.errors.join(" ")).not.toContain("bad-5");
  });

  it("counts ungrouped cases and unused inputs, renders exactly the projected text, and never renders later events", () => {
    const c = compileGateFile({
      ...file,
      state: {
        title: "Desk",
        entries: [plan, { name: "reason", as: "untrusted", from: "reason" }],
      },
    });
    const input = { plan: "pro", reason: "Customer\nmessage", currency: "USD" };
    const events: CaseEvent[] = [
      snapshot("bad", { plan: "pro" }),
      { ...snapshot("ok", input), group: "customer" },
      { ...answer("ok", true), note: "private answer" },
      {
        schema: CASE_SCHEMA,
        id: "ok",
        task: file.task,
        kind: "observation",
        property: "reversed",
        source: "desk:ops",
        at: null,
        value: "later",
      },
      snapshot("last", input),
    ];
    const cases = foldCases(events);
    const result = validateGate(c, cases, { render: 1 });
    expect(result).toMatchObject({
      projected: 2,
      projectionErrors: 1,
      oracleCases: 2,
      withoutGroup: 2,
      unusedInputs: ["currency"],
      missingInputs: [],
    });
    expect(result.rendered).toEqual([{ id: "ok", text: c.project(input).text }]);
    expect(validateGate(c, cases).rendered).toEqual([]);
  });

  it("restricts findings to this task and development snapshots, even in mixed input", () => {
    const other = { ...snapshot("other", { plan: "ignored" }), task: "other" };
    const holdout = { ...snapshot("secret", { plan: "sealed" }), split: "holdout" as const };
    const cases = foldCases([other, holdout, snapshot("dev", { plan: "pro" })]);
    const result = validateGate(gate, cases, { render: 10 });
    expect(result.cases).toBe(1);
    expect(result.rendered).toEqual([{ id: "dev", text: "plan: pro" }]);
    expect(validateGate(gate, foldCases([other, holdout])).errors.join(" ")).toContain(
      "No development cases",
    );
  });
});

it("checks human decisions and escalations against the example refund gate", () => {
  const gate = compileGateFile(
    parseGateFile(
      JSON.parse(readFileSync(new URL("../examples/cases/gate.json", import.meta.url), "utf8")),
    ),
  );
  const input = {
    plan: "team",
    amount: 49.99,
    currency: "USD",
    prior_refunds: 0,
    purchased_at: "2026-06-01T00:00:00Z",
    requested_at: "2026-06-14T00:00:00Z",
    reason: "We closed our account.",
  };
  const cases = foldCases([
    snapshot("approved", input),
    answer("approved", true),
    snapshot("late", { ...input, requested_at: "2026-07-03T00:00:00Z" }),
    answer("late", false),
    snapshot("escalated", { ...input, amount: 501 }),
  ]);
  const result = validateGate(gate, cases, { render: 1 });
  expect(result).toMatchObject({
    errors: [],
    warnings: [],
    unusedInputs: ["currency"],
    cases: 3,
    oracleCases: 1,
    floors: [
      { id: "large-refund", fired: 1, answered: 0 },
      { id: "outside-window", fired: 1, answered: 1, answers: { false: 1 } },
    ],
    rendered: [{ id: "approved", text: gate.project(input).text }],
  });
});
