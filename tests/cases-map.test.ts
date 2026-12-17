import { describe, expect, it } from "vitest";
import { foldCases, parseCases, serializeCase } from "../src/cases/case.ts";
import { MAP_SCHEMA, type MapAnswer, type MapFile } from "../src/cases/files.ts";
import { applyMap, parseMapFile } from "../src/cases/map.ts";
import { readExport } from "../src/cases/read.ts";

const base = {
  schema: MAP_SCHEMA,
  task: "refund",
  id: "id",
  selection: { kind: "census" },
  input: {},
} as const;
const answer = {
  from: "status",
  values: { yes: true, no: false },
  skip: ["pending"],
  source: "desk:agent",
  route: "direct",
  exposed: false,
} as const satisfies MapAnswer;
const full = {
  ...base,
  at: "faced",
  group: "customer",
  input: {
    when: { from: "faced", type: "date" },
    amount: { from: "amount", type: "number" },
    paid: { from: "paid", type: "boolean" },
    reason: { from: "reason", type: "text" },
    plan: { from: "plan", type: "string" },
  },
  answer: { ...answer, note: "note", at: "decided", by: { from: "who", person: ["pat"] } },
  observations: [{ property: "returned", from: "later", type: "boolean", at: "observed" }],
} as const satisfies MapFile;
const json = (...rows: unknown[]) =>
  readExport(rows.map((r) => JSON.stringify(r)).join("\n"), "jsonl");

describe("map file", () => {
  it("accepts complete and answer-free maps", () => {
    expect(parseMapFile(full)).toEqual(full);
    expect(parseMapFile(base)).toEqual(base);
  });

  it("reports every bad declaration, including unknown keys at every level", () => {
    const bad = {
      ...full,
      schema: "ratchet.map/2",
      extra: 0,
      id: 0,
      task: "a\nb",
      at: "",
      group: [],
      selection: { kind: "nice", population: "", extra: 0 },
      input: { x: { from: "", type: "object", extra: 0 } },
      answer: {
        from: 1,
        values: { x: 0, bad: "" },
        source: "desk:",
        route: "bot",
        exposed: "false",
        skip: [0],
        at: 1,
        note: false,
        by: { from: 2, person: [null], extra: 0 },
        extra: 0,
      },
      observations: [{ from: false, type: "array", at: [], property: "", extra: 0 }],
    };
    let message = "";
    try {
      parseMapFile(bad);
    } catch (e) {
      message = String(e);
    }
    for (const key of [
      "schema",
      "task",
      "id",
      "at",
      "group",
      "selection.kind",
      "selection.population",
      "input.x.from",
      "input.x.type",
      "answer.from",
      "answer.values",
      "answer.source",
      "answer.route",
      "answer.exposed",
      "answer.skip",
      "answer.by.from",
      "answer.by.person",
      "answer.note",
      "answer.at",
      "observations[0].from",
      "observations[0].property",
      "observations[0].type",
      "observations[0].at",
    ]) {
      expect(message).toContain(key);
    }
    expect(message.match(/unexpected key "extra"/g)).toHaveLength(6);
  });

  it("refuses missing fields, wrong container types and ambiguous vocabularies", () => {
    for (const bad of [
      null,
      [],
      {},
      { ...base, selection: {} },
      { ...base, input: [] },
      { ...base, input: { "": { from: "x", type: "string" } } },
      { ...base, input: { x: {} } },
      { ...base, observations: {} },
      { ...base, observations: [null] },
      ...[
        null,
        {},
        { ...answer, values: {} },
        { ...answer, values: [] },
        { ...answer, values: { " yes ": true } },
        { ...answer, skip: ["yes"] },
        { ...answer, skip: "pending" },
        { ...answer, skip: ["x", "x"] },
        { ...answer, by: { from: "x", person: "pat" } },
        { ...answer, by: { person: [""] } },
        { ...answer, source: "desk:agent:" },
      ].map((a) => ({ ...base, answer: a })),
    ])
      expect(() => parseMapFile(bad)).toThrow(/Invalid map/);
  });

  it("lists leaks from every answer and observation selector even when the inputs are renamed", () => {
    const cols = ["status", "who", "note", "decided", "later", "observed"];
    const input = Object.fromEntries(
      cols.map((from, i) => [`alias${i}`, { from, type: "string" }]),
    );
    expect(() => parseMapFile({ ...full, input })).toThrow(
      /alias0.*status[\s\S]*alias1.*who[\s\S]*alias2.*note[\s\S]*alias3.*decided[\s\S]*alias4.*later[\s\S]*alias5.*observed/,
    );
  });

  it("blocks top-level JSON Pointer aliases without confusing distinct CSV headers", () => {
    const map = { ...base, answer, input: { leak: { from: "/status", type: "string" } } } as const;
    expect(() => applyMap(json({ id: "1", status: "yes" }), map)).toThrow(/answer or observation/);
    expect(applyMap(readExport("id,status,/status\n1,yes,ok", "csv"), map).summary.answers).toBe(1);
    expect(() =>
      applyMap(json({ id: "1", "a/b": "yes" }), {
        ...map,
        answer: { ...answer, from: "a/b" },
        input: { x: { from: "/a~1b", type: "string" } },
      }),
    ).toThrow(/answer or observation/);
  });

  it("requires all selectors to exist somewhere even when invalid rows may be skipped", () => {
    expect(() => applyMap(readExport("id\nx", "csv"), full, { skipInvalid: true })).toThrow(
      /faced[\s\S]*amount[\s\S]*status[\s\S]*who[\s\S]*observed/,
    );
    const map = { ...base, input: { p: { from: "/customer/plan", type: "string" } } } as const;
    expect(() => applyMap(json({ id: "x" }), map)).toThrow(/customer\/plan/);
    expect(() => applyMap(json({ id: "x" }), { ...map, id: "/x~" })).toThrow(/JSON Pointer/);
    const cases = foldCases(
      applyMap(
        json({ id: 1 }, { id: 2, customer: { plan: null } }, { id: 3, customer: { plan: "pro" } }),
        map,
      ).events,
    );
    expect(cases.map((c) => c.snapshot.input.p)).toEqual([null, null, "pro"]);
  });
});

describe("mapping an export", () => {
  it("preserves scalars, normalises times, and counts zone assumptions once per cell", () => {
    const table = json(
      {
        id: 1,
        customer: 42,
        faced: "2024-02-29T15:22",
        amount: " 1.23e2 ",
        paid: " y ",
        reason: " keep\nme ",
        plan: "free",
        status: " no ",
        who: "pat",
        decided: "2024-02-29T11:00:00-05:00",
        note: "note\nline",
        later: 1,
        observed: "2024-03-01",
      },
      {
        id: "b",
        status: "yes",
        who: "pat",
        plan: "",
        amount: " ",
        reason: null,
        later: false,
        observed: "2024-03-02T00:00:00.123",
      },
      { id: "c", status: "yes", who: "pat", customer: "42", faced: "2024-01-01", paid: true },
    );
    const { events, summary } = applyMap(table, full);
    const cases = foldCases(parseCases(events.map(serializeCase).join("\n")));
    expect(cases[0]).toMatchObject({
      id: "1",
      snapshot: {
        at: "2024-02-29T15:22:00.000Z",
        group: "42",
        input: {
          when: "2024-02-29T15:22:00.000Z",
          amount: 123,
          paid: true,
          reason: " keep\nme ",
          plan: "free",
        },
      },
      answers: [
        { truth: false, source: "desk:agent", note: "note\nline", at: "2024-02-29T16:00:00.000Z" },
      ],
      observations: [{ property: "returned", at: "2024-03-01T00:00:00.000Z", value: true }],
    });
    expect(cases[1]?.snapshot).toEqual(
      expect.objectContaining({
        at: null,
        input: { amount: null, plan: null, paid: null, when: null, reason: null },
      }),
    );
    expect(cases[1]?.snapshot).not.toHaveProperty("group");
    expect(cases[1]?.answers[0]).not.toHaveProperty("note");
    expect(summary).toMatchObject({
      rows: 3,
      cases: 3,
      groups: 1,
      answers: 3,
      assumedUtc: 2,
      undated: 1,
      earliest: "2024-01-01T00:00:00.000Z",
      latest: "2024-02-29T15:22:00.000Z",
      eligible: 3,
    });
  });

  it("reads exactly the boolean vocabulary irrespective of case", () => {
    const values = ["TrUe", "YEs", "y", "1", true, 1, "FALSE", "no", "N", "0", false, 0];
    const { events } = applyMap(json(...values.map((x, id) => ({ id, x }))), {
      ...base,
      input: { x: { from: "x", type: "boolean" } },
    });
    expect(foldCases(events).map((c) => c.snapshot.input.x)).toEqual(values.map((_, i) => i < 6));
  });

  it("keeps a machine ruling and a skipped raw value away from the answer", () => {
    const table = readExport("id,status,who\nx, pending ,pat\ny,yes,bot\nz,no,pat", "csv");
    const { events, summary } = applyMap(table, {
      ...base,
      answer: { ...answer, by: full.answer.by },
    });
    const [x, y, z] = foldCases(events);
    expect(x).toMatchObject({
      answers: [],
      observations: [{ property: "unanswered", value: " pending " }],
    });
    expect(y).toMatchObject({
      answers: [],
      observations: [
        { property: "decided_by", value: "bot" },
        { property: "machine_answer", value: "yes" },
      ],
    });
    expect(z?.answers[0]?.truth).toBe(false);
    expect(summary).toMatchObject({
      answers: 1,
      eligible: 1,
      unanswered: { machine: 1, skipped: 1, noAnswer: 0 },
    });
    expect(applyMap(table, base).summary.unanswered.noAnswer).toBe(3);
  });

  it("handles pick answers, exposure, route and selection independently", () => {
    const table = json({ id: "r", status: "yes" });
    for (const [route, exposed, cls] of [
      ["review", false, "blind"],
      ["direct", false, "census"],
      ["review", "unknown", "moment"],
      ["direct", true, "moment"],
      ["outcome", false, "consequence"],
      ["inferred", true, "consequence"],
    ] as const) {
      for (const kind of ["random", "census", "targeted", "unknown"] as const) {
        const result = applyMap(table, {
          ...base,
          selection: { kind },
          answer: { ...answer, route, exposed, values: { yes: "go" } },
        });
        expect(result.events[1]).toMatchObject({ truth: "go" });
        expect(result.summary.byClass[cls]).toBe(1);
        expect(result.summary.byRoute[route]).toBe(1);
        expect(result.summary.eligible).toBe(
          Number(["random", "census"].includes(kind) && ["census", "blind"].includes(cls)),
        );
      }
    }
  });

  it("rejects every bad cell without writing half a row, and samples only the first five ids", () => {
    const bad = {
      id: "bad",
      customer: {},
      faced: "2023-02-29",
      paid: "on",
      amount: "1.5 USD",
      reason: 2,
      plan: [],
      status: "surprise",
      note: {},
      decided: "yesterday",
      who: "bot",
      later: 3,
      observed: "April 1",
    };
    const table = json(
      bad,
      ...Array.from({ length: 6 }, (_, i) => ({ id: `b${i}`, status: "yes", amount: true })),
      { id: "", status: "no" },
      { id: "ok", status: "yes", who: "pat" },
    );
    expect(() => applyMap(table, full)).toThrow(
      /8 of 9 rows rejected[\s\S]*amount \| invalid number \| 7 \| "bad"[\s\S]*unmapped answer/,
    );
    const { events, summary } = applyMap(table, full, { skipInvalid: true });
    expect(new Set(events.map((e) => e.id))).toEqual(new Set(["ok"]));
    expect(summary).toMatchObject({ rows: 9, rejected: 8, parsedOnly: true, cases: 1, answers: 1 });
    expect(summary.problems.map((p) => p.column).sort()).toEqual(
      [
        "customer",
        "faced",
        "paid",
        "amount",
        "reason",
        "plan",
        "status",
        "note",
        "decided",
        "later",
        "observed",
        "id",
      ].sort(),
    );
    expect(summary.problems.find((p) => p.column === "amount")).toMatchObject({
      count: 7,
      ids: ["bad", "b0", "b1", "b2", "b3"],
    });
    expect(summary.problems.find((p) => p.column === "id")?.ids).toEqual(["line 8"]);
  });

  it("refuses permissive Date.parse dates, invalid offsets and non-finite numbers", () => {
    for (const at of [
      "2026-04-31",
      "2026-13-02",
      "02/03/2026",
      "2026-01-01T25:30",
      "2026-01-01T12:00+24:00",
      42,
    ]) {
      expect(() => applyMap(json({ id: "x", at }), { ...base, at: "at" })).toThrow(/invalid date/);
    }
    for (const n of ["Infinity", "NaN", "1e999", [], {}, false]) {
      expect(() =>
        applyMap(json({ id: "x", n }), { ...base, input: { n: { from: "n", type: "number" } } }),
      ).toThrow(/invalid number/);
    }
  });

  it("never treats an unknown status, including a machine's, as a skip or inherited key", () => {
    for (const status of ["Yes", "toString", "__proto__", "", null, "unmapped"]) {
      expect(() =>
        applyMap(json({ id: "1", status, who: "rule" }), {
          ...base,
          answer: { ...answer, by: full.answer.by },
        }),
      ).toThrow(/unmapped answer/);
    }
    const { events } = applyMap(json({ id: "1", status: "" }), {
      ...base,
      answer: { ...answer, skip: [""] },
    });
    expect(events[1]).toMatchObject({ property: "unanswered", value: "" });
  });

  it("counts exact duplicates once but refuses an ambiguous id even with skipInvalid", () => {
    const row = { id: "a", status: "yes" };
    expect(
      applyMap(json(row, { status: "yes", id: "a" }), { ...base, answer }).summary,
    ).toMatchObject({ rows: 2, cases: 1, answers: 1, duplicates: 1 });
    for (const changed of [
      { ...row, status: "no" },
      { ...row, x: 1 },
    ]) {
      expect(() =>
        applyMap(json(row, changed), { ...base, answer }, { skipInvalid: true }),
      ).toThrow(/"a".*different content.*1 and 2/);
    }
  });
});
