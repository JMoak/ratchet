import { describe, expect, it } from "vitest";
import {
  CASE_SCHEMA,
  CaseError,
  type CaseEvent,
  foldCases,
  parseCaseEvent,
} from "../src/cases/case.ts";
import {
  GATE_SCHEMA,
  type GateFile,
  MAP_SCHEMA,
  type MapFile,
  PLACEHOLDER,
} from "../src/cases/files.ts";
import { compileGateFile, parseGateFile } from "../src/cases/gatefile.ts";
import { applyMap, parseMapFile } from "../src/cases/map.ts";
import { readExport } from "../src/cases/read.ts";
import { assignSplits } from "../src/cases/split.ts";
import { placeholders, validateGate } from "../src/cases/validate.ts";

const snapshot = (id: string, at: string | null, extra: object = {}): CaseEvent =>
  ({
    schema: CASE_SCHEMA,
    kind: "snapshot",
    task: "t",
    id,
    at,
    input: {},
    selection: { kind: "census" },
    ...extra,
  }) as CaseEvent;

const answer = (id: string): CaseEvent => ({
  schema: CASE_SCHEMA,
  kind: "answer",
  task: "t",
  id,
  at: null,
  truth: true,
  source: "desk:agent",
  route: "direct",
  exposed: false,
});

describe("case times are ISO 8601 with a zone, so a file orders the same on every machine", () => {
  it.each([
    "2026-06-01",
    "2026-06-01T10:00Z",
    "2026-06-01T10:00:00.123Z",
    "2026-06-01T10:00:00+02:00",
  ])("accepts %s", (at) => {
    expect(parseCaseEvent(snapshot("a", at)).kind).toBe("snapshot");
  });

  it.each(["March 1 2026", "2026-06-01T10:00:00", "2026-06-01 10:00:00Z", "06/01/2026", ""])(
    "refuses %j",
    (at) => {
      expect(() => parseCaseEvent(snapshot("a", at))).toThrow(CaseError);
    },
  );
});

describe("folded cases follow their snapshots' order", () => {
  it("an answer that precedes its snapshot does not move its case forward", () => {
    const cases = foldCases([answer("late"), snapshot("first", null), snapshot("late", null)]);
    expect(cases.map((c) => c.id)).toEqual(["first", "late"]);
    expect(cases[1]?.answers).toHaveLength(1);
  });
});

describe("a case with no group is a group of its own", () => {
  it("a file with no group column still gets a sealed holdout, most recent cases first", () => {
    const events = Array.from({ length: 40 }, (_, i) =>
      snapshot(`c${String(i).padStart(2, "0")}`, `2026-06-${String(i + 1).padStart(2, "0")}`),
    ).slice(0, 30);
    const { summary, events: out } = assignSplits(events);
    expect(summary).toMatchObject({ datedGroups: 30, holdoutGroups: 9, holdout: 9, dev: 21 });
    const sealed = out.flatMap((e) =>
      e.kind === "snapshot" && e.split === "holdout" ? [e.id] : [],
    );
    expect(sealed).toEqual(["c21", "c22", "c23", "c24", "c25", "c26", "c27", "c28", "c29"]);
  });
});

describe("unsorted answer values", () => {
  const map = (answerExtra: object): MapFile =>
    ({
      schema: MAP_SCHEMA,
      task: "t",
      id: "id",
      selection: { kind: "census" },
      input: { amount: { from: "amount", type: "number" } },
      answer: {
        from: "decision",
        values: { approved: true },
        source: "desk:agent",
        route: "direct",
        exposed: false,
        ...answerExtra,
      },
    }) as MapFile;
  const table = readExport("id,amount,decision\n1,5,approved\n2,7,pending\n", "csv");

  it("a draft that lists them parses, so it can be saved and checked", () => {
    expect(parseMapFile(map({ unsorted: ["pending"] })).answer?.unsorted).toEqual(["pending"]);
    expect(
      parseMapFile(map({ values: {}, unsorted: ["approved", "pending"] })).answer?.values,
    ).toEqual({});
  });

  it("is refused at ingest until a person sorts each value", () => {
    expect(() => applyMap(table, map({ unsorted: ["pending"] }))).toThrow(
      /unsorted answer value.*"pending".*a person's/s,
    );
    expect(applyMap(table, map({ skip: ["pending"] })).summary.unanswered.skipped).toBe(1);
  });

  it("refuses a value listed twice across the lists, and an empty value map with nothing unsorted", () => {
    expect(() => parseMapFile(map({ unsorted: ["approved"] }))).toThrow(/both answer.values/);
    expect(() => parseMapFile(map({ skip: ["x"], unsorted: ["x"] }))).toThrow(
      /both answer.unsorted/,
    );
    expect(() => parseMapFile(map({ values: {} }))).toThrow(/non-empty object/);
  });
});

describe("a gate file cannot say more than a draft is allowed to", () => {
  const gate = (extra: object = {}): GateFile =>
    ({
      schema: GATE_SCHEMA,
      id: "g",
      task: "t",
      question: { kind: "judge", id: "q", prompt: "Approve?" },
      state: { entries: [{ name: "plan", as: "field", from: "plan" }] },
      floors: [],
      reversible: true,
      policy: { actAbove: 0.9 },
      promise: 0.95,
      ...extra,
    }) as GateFile;

  it("reads only blind and census labels: a draft cannot widen its own evidence", () => {
    expect(compileGateFile(gate()).sources).toEqual(["blind", "census"]);
    expect(compileGateFile(gate({ labels: { sources: ["blind"] } })).sources).toEqual(["blind"]);
    for (const cls of ["moment", "unknown", "consequence", "unregistered"]) {
      expect(() => parseGateFile(gate({ labels: { sources: [cls] } }))).toThrow(/blind.*census/);
    }
  });

  it("pins no model in the rollout scope until a freeze supplies the recorded one", () => {
    const asked = gate({ model: "typesafe/jev-1.13" });
    expect(compileGateFile(asked).spec.rollout?.evidence).toEqual({
      version: compileGateFile(asked).evidenceVersion,
    });
    expect(
      compileGateFile(asked, { pin: "typesafe/jev-1.13-20260917" }).spec.rollout?.evidence?.model,
    ).toBe("typesafe/jev-1.13-20260917");
  });

  it("a placeholder parses and is an error at validation, wherever a person must write", () => {
    const draft = gate({
      question: { kind: "judge", id: "q", prompt: `${PLACEHOLDER} write the question` },
      floors: [
        {
          id: "f",
          on: "plan",
          when: { op: "eq", value: "x" },
          action: "review",
          why: `${PLACEHOLDER} say why`,
        },
      ],
    });
    expect(placeholders(parseGateFile(draft))).toEqual(["question.prompt", 'floor "f" why']);
    const cases = foldCases([snapshot("a", null, { input: { plan: "pro" } })]);
    const findings = validateGate(compileGateFile(draft), cases);
    expect(findings.errors.filter((e) => e.includes("placeholder"))).toHaveLength(2);
    expect(validateGate(compileGateFile(gate()), cases).errors).toEqual([]);
  });
});

describe("timestamps as exports write them", () => {
  it("reads a space between date and time as the T, as UTC, and counts the assumption", () => {
    const table = readExport("id,at\n1,2026-01-05 10:22:00\n2,2026-01-06T08:00:00+01:00\n", "csv");
    const { events, summary } = applyMap(table, {
      schema: MAP_SCHEMA,
      task: "t",
      id: "id",
      at: "at",
      selection: { kind: "census" },
      input: {},
    });
    expect(events.map((e) => (e.kind === "snapshot" ? e.at : undefined))).toEqual([
      "2026-01-05T10:22:00.000Z",
      "2026-01-06T07:00:00.000Z",
    ]);
    expect(summary.assumedUtc).toBe(1);
  });

  it("still refuses a date in another order, which no rule could read safely", () => {
    const table = readExport("id,at\n1,01/05/2026 10:22\n", "csv");
    expect(() =>
      applyMap(table, {
        schema: MAP_SCHEMA,
        task: "t",
        id: "id",
        at: "at",
        selection: { kind: "census" },
        input: {},
      }),
    ).toThrow(/invalid date/);
  });
});
