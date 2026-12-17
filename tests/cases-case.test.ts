import { describe, expect, it } from "vitest";
import {
  ANSWER_ROUTES,
  answerClass,
  byDecisionTime,
  CASE_SCHEMA,
  type CaseAnswer,
  CaseError,
  type CaseObservation,
  type CaseSnapshot,
  caseIdentity,
  foldCases,
  labelOrder,
  ledgerSource,
  parseCaseEvent,
  parseCases,
  serializeCase,
} from "../src/cases/case.ts";
import { trustOf } from "../src/ledger/sources.ts";

const head = { schema: CASE_SCHEMA, task: "refund", id: "r1", at: "2026-06-03T12:34:00Z" } as const;
const snapshot: CaseSnapshot = {
  ...head,
  kind: "snapshot",
  group: "g1",
  selection: { kind: "random", population: "June requests" },
  split: "dev",
  input: { note: "two\nlines", amount: 12.34, paid: true, missing: null },
};
const answer: CaseAnswer = {
  ...head,
  kind: "answer",
  source: "desk:agent:one",
  truth: false,
  exposed: false,
  route: "direct",
  note: "reason",
};
const observation: CaseObservation = {
  ...head,
  kind: "observation",
  property: "reversed",
  source: "export:column:reversed",
  at: null,
  value: false,
};

describe("case file contract", () => {
  it("round trips each event and keeps blank lines out of the record", () => {
    const events = [snapshot, answer, observation];
    for (const e of events) expect(parseCaseEvent(e)).toEqual(e);
    expect(parseCases(`\r\n${events.map(serializeCase).join("\r\n  \n")}\n`)).toEqual(events);
    expect(parseCaseEvent({ ...answer, truth: "high" })).toMatchObject({ truth: "high" });
  });

  it.each([snapshot, answer, observation])("refuses extra fields on a $kind", (event) => {
    expect(() => parseCaseEvent({ ...event, trust: "blind" })).toThrow(/unexpected key "trust"/);
  });

  it("refuses malformed headers, selection, flat values, times and provenance", () => {
    const { at: _, ...missing } = snapshot;
    for (const bad of [
      null,
      [],
      missing,
      { ...snapshot, schema: "ratchet.case/2" },
      { ...snapshot, kind: "label" },
      { ...snapshot, id: " " },
      { ...snapshot, task: "two\u2028lines" },
      { ...snapshot, group: "\nx" },
      { ...snapshot, at: "not a time" },
      { ...snapshot, split: "train" },
      { ...snapshot, input: [] },
      { ...snapshot, input: { "": 1 } },
      { ...snapshot, input: { x: { nested: 1 } } },
      { ...snapshot, input: { x: Infinity } },
      { ...snapshot, selection: null },
      { ...snapshot, selection: { kind: "uniform" } },
      { ...snapshot, selection: { kind: "random", trust: true } },
      { ...snapshot, selection: { kind: "random", population: "\n" } },
      { ...answer, source: "unsourced" },
      { ...answer, route: "model" },
      { ...answer, exposed: "no" },
      { ...answer, truth: 0 },
      { ...answer, truth: "" },
      { ...answer, note: 1 },
      { ...observation, property: "" },
      { ...observation, value: [] },
      { ...observation, source: "" },
    ])
      expect(() => parseCaseEvent(bad)).toThrow(CaseError);
  });

  it("reports physical line numbers for up to five malformed events and counts all of them", () => {
    const bad = [serializeCase(snapshot), "", "{bad", "null", "[]", "{}", "0", "not JSON"].join(
      "\n",
    );
    expect(() => parseCases(bad)).toThrow(
      /6 malformed case lines \(and 1 more\).*line 3: not JSON.*line 7:/,
    );
  });

  it("deduplicates on event content, ignoring only snapshot split and input order", () => {
    const again = {
      ...snapshot,
      split: "holdout",
      input: Object.fromEntries(Object.entries(snapshot.input).reverse()),
    } as const;
    expect(caseIdentity(snapshot)).toEqual(caseIdentity(again));
    expect(caseIdentity(answer)).not.toEqual(caseIdentity({ ...answer, truth: true }));
    expect(caseIdentity(observation)).not.toEqual(caseIdentity({ ...observation, at: head.at }));
    const other = { ...snapshot, task: "other" };
    const second = { ...answer, note: "changed" };
    expect(
      foldCases([snapshot, answer, observation, other, again, answer, observation, second]),
    ).toEqual([
      {
        task: "refund",
        id: "r1",
        snapshot,
        answers: [answer, second],
        observations: [observation],
      },
      { task: "other", id: "r1", snapshot: other, answers: [], observations: [] },
    ]);
  });

  it("never replaces an old snapshot or discards an orphan", () => {
    expect(() => foldCases([snapshot, { ...snapshot, input: { amount: 999 } }])).toThrow(
      /different snapshots.*refund\/r1/,
    );
    for (const event of [answer, observation]) {
      expect(() => foldCases([snapshot, { ...event, id: "lost" }])).toThrow(
        /no snapshot.*refund\/lost/,
      );
    }
  });

  it("replays by instant across offsets, with id breaking dated and undated ties", () => {
    const cases = foldCases([
      { ...snapshot, id: "z", at: null },
      { ...snapshot, id: "c", at: "2026-06-03T08:34:00-04:00" },
      { ...snapshot, id: "b" },
      { ...snapshot, id: "a", at: null },
      { ...snapshot, id: "d", at: "2026-06-03T13:00:00+01:00" },
    ]);
    expect(cases.sort(byDecisionTime).map((c) => c.id)).toEqual(["d", "b", "c", "a", "z"]);
  });
});

describe("answer provenance", () => {
  for (const route of ANSWER_ROUTES) {
    for (const exposed of [false, true, "unknown"] as const) {
      it(`maps ${route} exposed=${exposed} through the actual source registry`, () => {
        const [cls, kind] = {
          direct: exposed === false ? ["census", "census"] : ["moment", "assisted"],
          review: exposed === false ? ["blind", "blind"] : ["moment", "assisted"],
          inferred: ["consequence", "inferred"],
          outcome: ["consequence", "outcome"],
        }[route];
        const a = { ...answer, route, exposed };
        expect(answerClass(a)).toBe(cls);
        expect(ledgerSource(a)).toBe(`case:${kind}:desk:agent:one`);
        expect(trustOf(ledgerSource(a))).toBe(cls);
      });
    }
  }

  it("attaches the strongest class last and retains file order within a class", () => {
    const labels: CaseAnswer[] = [
      { ...answer, route: "review" },
      answer,
      { ...answer, exposed: true },
      { ...answer, route: "outcome" },
      { ...answer, note: "second" },
      { ...answer, route: "inferred" },
    ];
    const original = [...labels];
    expect(labelOrder(labels)).toEqual([3, 5, 2, 1, 4, 0].map((i) => original[i]));
    expect(labels).toEqual(original);
  });
});
