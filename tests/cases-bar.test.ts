import { expect, it } from "vitest";
import { resolvePlan } from "../src/acceptance.ts";
import { PASS_CHANCE_GOAL, proposeBar } from "../src/cases/bar.ts";
import type { ActRow } from "../src/ledger/exact-bar.ts";

const clean = (n: number, go = 0.95): ActRow[] =>
  Array.from({ length: n }, () => ({ go, right: true }));
const twoActs = resolvePlan({ target: 0.5, confidence: 0.75 });
const fiveActs = resolvePlan({ target: 0.5 });

it("counts coverage by row and errors by group, only where the wrong rows would act", () => {
  const rows = [
    { go: 0.8, right: false, group: "0" },
    { go: 0.94, right: true },
    { go: 0.91, right: true, group: "0" },
    { go: 0.9, right: true, group: "0" },
    { go: 0.8, right: false, group: "0" },
    { go: 0.74, right: true },
  ];
  const fit = proposeBar(rows, twoActs);
  expect(fit.rows).toBe(6);
  expect(fit.edges.map((e) => e.edge)).toEqual(Array.from({ length: 19 }, (_, i) => (i + 1) / 20));
  expect(proposeBar(rows.toReversed(), twoActs)).toEqual(fit);
  // Two clean groups give sqrt(1 - confidence), exactly the promise.
  expect(fit.edges.find((e) => e.edge === 0.9)).toMatchObject({
    rows: 3,
    coverage: 1 / 2,
    units: 2,
    wrong: 0,
    lowerBound: 0.5,
    accepted: true,
    estimatedPrecision: 5 / 6,
    passChance: expect.closeTo((5 / 6) ** 2, 10),
  });
  // One right out of two gives 1 - (1 - p)^2 = 1/4 at the lower bound.
  expect(fit.edges.find((e) => e.edge === 0.8)).toMatchObject({
    rows: 5,
    coverage: 5 / 6,
    units: 2,
    wrong: 1,
    lowerBound: expect.closeTo(1 - Math.sqrt(3 / 4), 10),
    accepted: false,
    estimatedPrecision: 0.5,
    passChance: expect.closeTo(1 / 4, 10),
  });
  expect(fit.edges.find((e) => e.edge === 0.7)).toMatchObject({ rows: 6, units: 3, wrong: 1 });
});

it("gives a single clean group less than certainty and proposes nothing without support", () => {
  const fit = proposeBar(clean(1), fiveActs);
  expect(fit.edges[0]).toMatchObject({
    lowerBound: expect.closeTo(0.05, 10),
    estimatedPrecision: 3 / 4,
    passChance: expect.closeTo((3 / 4) ** 5, 10),
    accepted: false,
  });
  expect(fit.proposed).toBeUndefined();
  expect(fit.reachesGoal).toBe(false);
  const empty = proposeBar([], fiveActs);
  expect(empty.proposed).toBeUndefined();
  expect(empty.edges[0]).toMatchObject({ rows: 0, coverage: 0, units: 0, lowerBound: 0 });
});

it("adds the probabilities of zero and one wrong act when the plan allows one", () => {
  const plan = resolvePlan({ target: 0.5, confidence: 0.75, maxErrors: 1 });
  expect(plan.sampleSize).toBe(5);
  const fit = proposeBar(clean(3), plan);
  const p = 7 / 8;
  expect(fit.proposed?.passChance).toBeCloseTo(p ** 5 + 5 * (1 - p) * p ** 4, 10);
  expect(fit.reachesGoal).toBe(true);
});

it("takes the lowest bar reaching four chances in five, even when a higher bar does better", () => {
  const fit = proposeBar(
    [...clean(13), { go: 0.9, right: false }, { go: 0.8, right: false }],
    twoActs,
  );
  expect(PASS_CHANCE_GOAL).toBe(0.8);
  expect(fit.edges[0]?.accepted).toBe(true);
  expect(fit.edges[0]?.passChance).toBeCloseTo((13.5 / 16) ** 2, 10);
  expect(fit.edges.at(-1)?.passChance).toBeCloseTo((13.5 / 14) ** 2, 10);
  expect(fit.proposed?.edge).toBe(0.85);
  expect(fit.proposed?.passChance).toBeCloseTo(0.81, 10);
  expect(fit.reachesGoal).toBe(true);
});

it("reports a shortfall and breaks a tie at the best chance toward the lower bar", () => {
  const fit = proposeBar([...clean(8), { go: 0.8, right: false }], fiveActs);
  expect(fit.edges[0]?.accepted).toBe(true);
  expect(fit.proposed?.edge).toBe(0.85);
  expect(fit.proposed?.passChance).toBeCloseTo((8.5 / 9) ** 5, 10);
  expect(fit.reachesGoal).toBe(false);
});

it("checks every allowed edge even if a stricter one missed the promise", () => {
  const rows = [...clean(1), { go: 0.95, right: false }, ...clean(3, 0.9)];
  const fit = proposeBar(rows, twoActs, 0.85);
  expect(fit.edges.map((e) => [e.edge, e.accepted])).toEqual([
    [0.9, true],
    [0.95, false],
  ]);
  expect(fit.proposed?.edge).toBe(0.9);
  expect(proposeBar(rows, twoActs, 0.9).proposed).toBeUndefined();
  expect(proposeBar(rows, twoActs, 0.95).edges).toEqual([]);
});

it("excludes a better pass estimate when its lower bound misses the promise", () => {
  const fit = proposeBar([...clean(4), ...clean(4, 0.9), { go: 0.9, right: false }], fiveActs);
  expect(fit.edges.at(-1)).toMatchObject({
    accepted: false,
    passChance: expect.closeTo(0.9 ** 5, 10),
  });
  expect(fit.proposed?.edge).toBe(0.05);
  expect(fit.proposed?.passChance).toBeCloseTo(0.85 ** 5, 10);
});

it("refuses invalid scores instead of counting them for or against a bar", () => {
  for (const go of [-0.01, 1.01, Number.NaN]) {
    expect(() => proposeBar(clean(1, go), twoActs)).toThrow(/go must be a probability/);
    expect(() => proposeBar([], twoActs, go)).toThrow(/refuseBelow/);
  }
  const malformed = (row: unknown) => () => proposeBar([row as ActRow], twoActs);
  expect(malformed({ go: 1, right: "false" })).toThrow(/right must be a boolean/);
  expect(malformed({ go: 1, right: true, group: 0 })).toThrow(/group must be a string/);
});
