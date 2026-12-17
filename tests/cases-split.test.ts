import { describe, expect, it } from "vitest";
import { CASE_SCHEMA, type CaseEvent, type CaseSnapshot, foldCases } from "../src/cases/case.ts";
import { assignSplits } from "../src/cases/split.ts";

const day = (n: number) => `2026-06-${String(n).padStart(2, "0")}T12:00:00Z`;
function snapshot(id: string, at: string | null, group?: string): CaseSnapshot {
  return {
    schema: CASE_SCHEMA,
    kind: "snapshot",
    task: "refund",
    id,
    at,
    input: {},
    selection: { kind: "random" },
    ...(group === undefined ? {} : { group }),
  };
}
const dated = (n: number) =>
  Array.from({ length: n }, (_, i) => snapshot(String(i + 1), day(i + 1), `g${i + 1}`));
const sides = (events: readonly CaseEvent[]) =>
  Object.fromEntries(foldCases(events).map((c) => [c.id, c.snapshot.split]));

describe("sealed assignment", () => {
  it("defaults to 30% of dated groups regardless of the number of cases they contain", () => {
    const rows = [
      ...dated(20),
      snapshot("repeat", day(30), "g1"),
      snapshot("other", null, "g20"),
      snapshot("latest", day(30), "g20"),
      snapshot("unknown", null, "missing"),
      snapshot("solo", day(25)),
    ];
    const { events, summary } = assignSplits(rows);
    // An ungrouped dated case is a group of its own: 20 named groups and `solo` make 21 units,
    // and the six most recent are `solo` (day 25) and g16 to g20.
    expect(summary).toMatchObject({
      datedGroups: 21,
      holdoutGroups: 6,
      holdout: 8,
      dev: 17,
      unsplit: 0,
      reason: "assigned",
    });
    expect(sides(events)).toMatchObject({
      "15": "dev",
      "16": "holdout",
      "20": "holdout",
      repeat: "dev",
      other: "holdout",
      latest: "holdout",
      unknown: "dev",
      solo: "holdout",
    });
    expect(sides(assignSplits([...rows].reverse()).events)).toEqual(sides(events));
    expect(rows.every((c) => c.split === undefined)).toBe(true);
  });

  it("uses earliest instants, then group id, independently of row order and local collation", () => {
    const rows = [
      snapshot("one", "2026-06-02T13:00:00+01:00", "a"),
      snapshot("two", day(2), "b"),
      snapshot("three", "2026-06-02T12:59:59+01:00", "z"),
      snapshot("four", day(5), "c"),
      snapshot("five", day(1), "c"),
    ];
    const { events } = assignSplits(rows, { minGroups: 4, holdoutShare: 0.25 });
    expect(sides(events)).toEqual({
      one: "dev",
      two: "holdout",
      three: "dev",
      four: "dev",
      five: "dev",
    });
  });

  it("withholds nothing before the minimum, including groups without any dates", () => {
    const rows = [...dated(19), snapshot("twenty", null, "g20"), snapshot("many", day(29), "g1")];
    const result = assignSplits(rows);
    expect(result.summary).toMatchObject({
      dev: 21,
      holdout: 0,
      datedGroups: 19,
      reason: "too few dated groups",
    });
    expect(assignSplits(dated(20), { holdoutShare: 0 }).summary).toMatchObject({
      dev: 20,
      reason: "disabled",
    });
    for (const holdoutShare of [-1, NaN, 1, 1.1])
      expect(() => assignSplits(rows, { holdoutShare })).toThrow(/share/);
    for (const minGroups of [0, 0.5, NaN])
      expect(() => assignSplits(rows, { minGroups })).toThrow(/minGroups/);
  });

  it("rejects a stored snapshot on both sides, even though its event identity ignores split", () => {
    const row = snapshot("one", day(1), "g1");
    expect(() =>
      assignSplits([row], {
        existing: [
          { ...row, split: "holdout" },
          { ...row, split: "dev" },
        ],
      }),
    ).toThrow(/conflicting existing splits.*refund\/one/);
  });

  it("keeps both old sides fixed and seals new history from groups already held", () => {
    const existing = assignSplits(dated(20)).events;
    const next = [
      ...dated(20),
      snapshot("late", day(1), "g20"),
      snapshot("future", day(30), "g30"),
    ];
    const result = assignSplits(next, { existing, holdoutShare: 0 });
    expect(result.summary).toMatchObject({
      dev: 14,
      holdout: 7,
      holdoutGroups: 6,
      lateSealed: 1,
      unsplit: 1,
      reason: "existing split",
    });
    expect(sides(result.events)).toEqual({
      ...sides(existing),
      late: "holdout",
      future: undefined,
    });
    expect(result.events.at(-1)).not.toHaveProperty("split");
    expect(assignSplits(next, { existing: [] }).summary.unsplit).toBe(22);
    expect(() => assignSplits([snapshot("20", day(3), "g20")], { existing })).toThrow(
      /different snapshots.*refund\/20/,
    );
  });

  it("uses the decision instant and never moves an existing unsplit case", () => {
    const unsplit = snapshot("unsplit", day(1), "g20");
    const existing = [...assignSplits(dated(20)).events, unsplit];
    const late = snapshot("late", "2026-06-23T12:59:59.999+01:00", "g20");
    const incoming = [
      snapshot("after", day(25), "g20"),
      snapshot("at", "2026-06-23T13:00:00+01:00", "g20"),
      late,
      late,
      snapshot("unknown", null, "g20"),
      snapshot("other", null, "g2"),
      unsplit,
    ];
    const { events, summary } = assignSplits(incoming, { existing, frozenAt: day(23) });
    expect(summary).toMatchObject({ holdout: 2, lateSealed: 2, holdoutGroups: 1, unsplit: 4 });
    expect(sides(events)).toEqual({
      after: undefined,
      at: undefined,
      late: "holdout",
      unknown: "holdout",
      other: undefined,
      unsplit: undefined,
    });
    expect(assignSplits(incoming, { existing }).summary.lateSealed).toBe(4);
    expect(() => assignSplits(incoming, { existing, frozenAt: "bad" })).toThrow(/frozenAt/);
  });

  it("keeps ungrouped cases independent even when their ids match group names", () => {
    const existing = [
      { ...snapshot("solo", day(1)), split: "holdout" as const },
      { ...snapshot("previous", day(1), "named"), split: "holdout" as const },
    ];
    const { summary } = assignSplits(
      [snapshot("named", null), snapshot("another", null, "solo"), snapshot("third", day(2))],
      { existing },
    );
    expect(summary).toMatchObject({ holdout: 0, lateSealed: 0, holdoutGroups: 0, unsplit: 3 });
  });
});
