import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CaseError } from "../src/cases/case.ts";
import { type ColumnType, MAP_SCHEMA } from "../src/cases/files.ts";
import { applyMap } from "../src/cases/map.ts";
import {
  type ColumnRole,
  PROFILE_SCHEMA,
  profileExport,
  proposeRoles,
  readsYesNo,
} from "../src/cases/profile.ts";
import { type ExportTable, readExport } from "../src/cases/read.ts";

const refunds = readExport(readFileSync("examples/cases/refunds.csv", "utf8"), "csv");

const cell = (v: unknown): string => {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};
const csv = (header: readonly string[], rows: readonly (readonly unknown[])[]): ExportTable =>
  readExport([header, ...rows].map((r) => r.map(cell).join(",")).join("\n"), "csv");
const jsonl = (...rows: unknown[]): ExportTable =>
  readExport(rows.map((r) => JSON.stringify(r)).join("\n"), "jsonl");

const roles = (table: ExportTable): Record<string, ColumnRole> =>
  Object.fromEntries(proposeRoles(table).roles.map((r) => [r.column, r.role]));
const column = (table: ExportTable, name: string) => {
  const found = profileExport(table).columns.find((c) => c.column === name);
  if (found === undefined) throw new Error(`no column ${name}`);
  return found;
};
const day = (i: number): string => new Date(Date.UTC(2026, 0, 1 + i, 9)).toISOString();

describe("profiling an export", () => {
  it("describes each column of the refund export from its values alone", () => {
    const profile = profileExport(refunds);
    expect(profile).toMatchObject({ schema: PROFILE_SCHEMA, format: "csv", rows: 600 });
    expect(profile.columns.map((c) => c.column)).toEqual(refunds.columns);
    expect(column(refunds, "request_id")).toMatchObject({
      filled: 600,
      share: 1,
      distinct: 600,
      type: "string",
      reads: [],
    });
    expect(column(refunds, "request_id").values).toBeUndefined();
    expect(column(refunds, "amount")).toMatchObject({
      type: "number",
      reads: ["number"],
      number: { min: 5.01, max: 897.71, integers: false },
    });
    const amount = column(refunds, "amount").number;
    expect(amount?.p25).toBeLessThan(amount?.p50 as number);
    expect(amount?.p50).toBeLessThan(amount?.p75 as number);
    expect(column(refunds, "prior_refunds")).toMatchObject({
      type: "number",
      distinct: 6,
      number: { min: 0, max: 5, integers: true },
    });
    expect(column(refunds, "requested_at")).toMatchObject({
      type: "date",
      reads: ["date"],
      date: { earliest: "2026-06-01T09:32:01.820Z", zoneless: 0 },
    });
    expect(column(refunds, "currency").values).toEqual([{ value: "USD", count: 600 }]);
    expect(column(refunds, "decision").values).toEqual([
      { value: "approved", count: 241 },
      { value: "denied", count: 210 },
      { value: "escalated", count: 149 },
    ]);
    expect(column(refunds, "reversed")).toMatchObject({ type: "boolean", reads: ["boolean"] });
    // Free text is described by its length and never listed, however few values it takes.
    const reason = column(refunds, "reason");
    expect(reason).toMatchObject({ type: "text", distinct: 25 });
    expect(reason.values).toBeUndefined();
    expect(reason.length).toMatchObject({ words: 8, max: 126 });
  });

  it("is deterministic", () => {
    expect(profileExport(refunds)).toEqual(profileExport(refunds));
    expect(proposeRoles(refunds)).toEqual(proposeRoles(refunds));
  });

  it("gives a column a type only when ingest reads every value as that type", () => {
    const samples: unknown[] = [
      "12",
      " 7 ",
      "-0.5",
      "1e3",
      "0x10",
      "007",
      "1,234",
      "$5",
      "Infinity",
      "NaN",
      "true",
      "Yes",
      "y",
      "N",
      "1",
      "0",
      "t",
      "maybe",
      "2026-03-01",
      "2026-02-30",
      "2026-13-01",
      "2026-03-01T10:00",
      "2026-03-01T10:00:00Z",
      "2026-03-01t10:00:00.123+01:00",
      "2026-03-01T10:00:00+0100",
      "2026-03-01T24:00:00Z",
      "2026-03-01 10:00:00",
      "03/01/2026",
      "March 1 2026",
      12,
      0,
      1.5,
      true,
      false,
      "free text here",
    ];
    for (const sample of samples) {
      const table = jsonl({ id: "a", v: sample });
      const reads = column(table, "v").reads;
      for (const type of ["number", "boolean", "date"] as const) {
        let accepted = true;
        try {
          applyMap(table, {
            schema: MAP_SCHEMA,
            task: "t",
            id: "id",
            selection: { kind: "unknown" },
            input: { v: { from: "v", type } },
          });
        } catch (e) {
          if (!(e instanceof CaseError)) throw e;
          accepted = false;
        }
        expect(reads.includes(type), `${JSON.stringify(sample)} as ${type}`).toBe(accepted);
      }
    }
  });

  it("keeps a code a string, and reads 0 and 1 as numbers unless the name says flag", () => {
    const table = csv(
      ["zip", "retries", "is_vip", "ticket"],
      [
        ["02134", "0", "1", "12345678901234567890"],
        ["10001", "1", "0", "12345678901234567891"],
      ],
    );
    expect(column(table, "zip")).toMatchObject({ type: "string", reads: ["number"] });
    expect(column(table, "ticket")).toMatchObject({ type: "string", reads: ["number"] });
    expect(column(table, "retries")).toMatchObject({
      type: "number",
      reads: ["number", "boolean"],
    });
    expect(column(table, "is_vip").type).toBe("boolean");
  });

  it("says why a column that looks like dates or numbers is not read as one", () => {
    const table = csv(
      ["id", "opened", "total", "empty"],
      [
        ["a", "01/05/2026 10:22", "$1,200.50", ""],
        ["b", "01/06/2026 08:00", "$15.00", " "],
      ],
    );
    expect(column(table, "opened")).toMatchObject({ type: "string", reads: [] });
    expect(column(table, "opened").hint).toContain("ISO 8601");
    expect(column(table, "total").hint).toContain("plain numbers");
    expect(column(table, "empty")).toMatchObject({ type: "empty", filled: 0, distinct: 0 });
    const proposed = proposeRoles(table);
    expect(proposed.time).toBeUndefined();
    expect(proposed.notes.join(" ")).toContain("opened is named like a decision time");
  });

  it("opens nested JSON into pointer columns and leaves lists unread", () => {
    const table = jsonl(
      { id: 1, customer: { id: "c1", plan: "pro" }, tags: ["a"], "/odd": 1, mixed: "x" },
      { id: 2, customer: { id: "c1", plan: "free" }, tags: [], "/odd": 2, mixed: 3 },
      { id: 3, customer: { id: "c2", plan: "pro" }, "/odd": 3, mixed: true },
    );
    const profile = profileExport(table);
    expect(profile.columns.map((c) => c.column)).toEqual([
      "id",
      "/customer/id",
      "/customer/plan",
      "tags",
      "/~1odd",
      "mixed",
    ]);
    expect(column(table, "/customer/plan")).toMatchObject({ type: "string", distinct: 2 });
    expect(column(table, "tags")).toMatchObject({ type: "mixed" });
    expect(column(table, "tags").hint).toContain("list or an object");
    expect(column(table, "mixed")).toMatchObject({ type: "mixed" });
    expect(column(table, "/~1odd")).toMatchObject({ type: "number", filled: 3 });
    expect(roles(table)).toMatchObject({ id: "id", tags: "none", mixed: "none" });
  });
});

describe("proposing roles", () => {
  it("finds the id, time, group, text and answer the refund generator implies", () => {
    const proposed = proposeRoles(refunds);
    expect(proposed).toMatchObject({
      id: "request_id",
      time: "requested_at",
      group: "customer_id",
      answer: "decision",
      answerTime: "decided_at",
      decider: "decided_by",
      notes: [],
    });
    expect(roles(refunds)).toEqual({
      request_id: "id",
      customer_id: "group",
      requested_at: "time",
      purchased_at: "input",
      amount: "input",
      currency: "input",
      plan: "input",
      prior_refunds: "input",
      reason: "text",
      decision: "answer",
      decided_by: "decider",
      decided_at: "answer-time",
      reversed: "later",
    });
    // Every proposal carries its reason, and reads as a guess: a name or a count, never a claim.
    for (const r of proposed.roles) expect(r.reason.length).toBeGreaterThan(8);
    const why = Object.fromEntries(proposed.roles.map((r) => [r.column, r.reason]));
    expect(why.request_id).toContain("named like an id");
    expect(why.requested_at).toContain("named like when the case arrived");
    expect(why.reversed).toBe("named like an outcome");
    expect(why.decided_at).toContain("dated after requested_at on every row");
  });

  it("keeps out of the evidence whatever may have been recorded with or after the decision", () => {
    const rows = Array.from({ length: 40 }, (_, i) => {
      const denied = i % 2 === 1;
      return [
        `T-${i}`,
        day(i),
        day(i + 1),
        day(i + 3),
        day(i + 2),
        10 + i,
        denied ? "denied" : "approved",
        denied ? "rejected" : "accepted",
        denied ? `D${i % 3}` : "",
        i % 2 ? "ana" : "raj",
        denied ? "Outside the window, told the customer." : "Fine.",
        i % 5 === 0 ? "yes" : "no",
      ];
    });
    const table = csv(
      [
        "ticket",
        "created_at",
        "closed_at",
        "updated_at",
        "shipped_at",
        "amount",
        "decision",
        "status",
        "denial_code",
        "approved_by",
        "reviewer_notes",
        "chargeback",
      ],
      rows,
    );
    expect(roles(table)).toEqual({
      ticket: "id",
      created_at: "time",
      closed_at: "answer-time",
      updated_at: "later",
      shipped_at: "later",
      amount: "input",
      decision: "answer",
      status: "later",
      denial_code: "later",
      approved_by: "decider",
      reviewer_notes: "note",
      chargeback: "later",
    });
    const why = Object.fromEntries(proposeRoles(table).roles.map((r) => [r.column, r.reason]));
    expect(why.denial_code).toContain('filled almost only where decision is "denied"');
    expect(why.shipped_at).toContain("dated after created_at on every row");
    expect(why.status).toContain("in case it restates the answer");
    expect(why.updated_at).toContain("later edit");
  });

  it("never takes a date nobody named for a request or a decision as the decision time", () => {
    const table = csv(
      ["id", "due_date", "amount"],
      Array.from({ length: 12 }, (_, i) => [`a${i}`, day(i).slice(0, 10), i]),
    );
    const proposed = proposeRoles(table);
    expect(proposed.time).toBeUndefined();
    expect(roles(table).due_date).toBe("input");
    expect(proposed.notes.join(" ")).toContain("No decision time proposed: due_date");
    expect(proposed.notes.join(" ")).toContain("Undated cases seal no holdout");
  });

  it("prefers the earlier of a requested and a decided date, whatever the column order", () => {
    const table = csv(
      ["id", "resolved_on", "submitted_on", "verdict"],
      Array.from({ length: 12 }, (_, i) => [`a${i}`, day(i + 2), day(i), i % 2 ? "ok" : "fail"]),
    );
    expect(proposeRoles(table)).toMatchObject({
      time: "submitted_on",
      answerTime: "resolved_on",
      answer: "verdict",
    });
    // With only a decided date, that is the nearest the file has, and it is not also the answer's.
    const only = csv(
      ["id", "resolved_on", "verdict"],
      Array.from({ length: 12 }, (_, i) => [`a${i}`, day(i), i % 2 ? "ok" : "fail"]),
    );
    const proposed = proposeRoles(only);
    expect(proposed.time).toBe("resolved_on");
    expect(proposed.answerTime).toBeUndefined();
    expect(proposed.roles.find((r) => r.role === "time")?.reason).toContain("nearest the file has");
  });

  it("says so when no group or no id can be proposed, and does not invent one", () => {
    const table = csv(
      ["plan", "amount"],
      [
        ["pro", 1],
        ["pro", 1],
        ["free", 2],
      ],
    );
    const proposed = proposeRoles(table);
    expect(proposed.id).toBeUndefined();
    expect(proposed.group).toBeUndefined();
    expect(proposed.notes.join(" ")).toContain("No column can serve as an id");
    expect(proposed.notes.join(" ")).toContain("No group proposed");
    // An id-like column that repeats is a group only with enough values to be a unit.
    const lines = csv(
      ["line_no", "order_id", "plan_id"],
      Array.from({ length: 60 }, (_, i) => [i, `O-${i % 20}`, `P${i % 3}`]),
    );
    expect(proposeRoles(lines)).toMatchObject({ id: "line_no", group: "order_id" });
    expect(roles(lines).plan_id).toBe("input");
  });

  it("proposes a near-unique id with the warning, and a request's id before a customer's", () => {
    const table = csv(
      ["customer_id", "case_ref"],
      Array.from({ length: 20 }, (_, i) => [`C${i}`, `R${i}`]),
    );
    expect(proposeRoles(table).id).toBe("case_ref");
    const repeats = csv(
      ["case_id", "amount"],
      Array.from({ length: 20 }, (_, i) => [`R${i === 19 ? 0 : i}`, i % 4]),
    );
    const proposed = proposeRoles(repeats);
    expect(proposed.id).toBe("case_id");
    expect(proposed.notes.join(" ")).toContain("No column is unique and filled on every row");
  });

  it("does not take a flag, a reason code or who approved as the answer", () => {
    const table = csv(
      ["id", "is_vip", "approved_by", "decision_reason", "plan"],
      Array.from({ length: 12 }, (_, i) => [
        i,
        i % 2 ? "true" : "false",
        i % 2 ? "ana" : "raj",
        i % 3 ? "policy" : "fraud",
        i % 2 ? "pro" : "free",
      ]),
    );
    const proposed = proposeRoles(table);
    expect(proposed.answer).toBeUndefined();
    expect(proposed.decider).toBeUndefined();
    // With no answer to attach them to, who decided and why are still kept out of the evidence.
    expect(roles(table)).toMatchObject({
      is_vip: "input",
      approved_by: "later",
      decision_reason: "later",
      plan: "input",
    });
  });

  it("takes a routing as the answer, and tells who asked from who dealt with the case", () => {
    const table = csv(
      [
        "id",
        "created_by",
        "routed_to",
        "routed_by",
        "order_status",
        "status",
        "approval_code",
        "account",
      ],
      Array.from({ length: 24 }, (_, i) => [
        i,
        `u${i % 5}`,
        ["billing", "tech", "sales"][i % 3],
        i % 4 ? "ana" : "auto",
        i % 2 ? "shipped" : "pending",
        i % 2 ? "open" : "closed",
        `A${i % 3}`,
        `acc${i % 6}`,
      ]),
    );
    // The status of an order is evidence; the case's own status is what came of the decision.
    expect(roles(table)).toEqual({
      id: "id",
      created_by: "input",
      routed_to: "answer",
      routed_by: "decider",
      order_status: "input",
      status: "later",
      approval_code: "later",
      account: "group",
    });
    const why = Object.fromEntries(proposeRoles(table).roles.map((r) => [r.column, r.reason]));
    expect(why.account).toContain("named like an account");
    expect(why.status).toContain("the case's own status or result");
  });

  it("keeps a column named for the decision out of the evidence when it is not the answer", () => {
    const table = csv(
      ["id", "approved_amount", "final_status", "amount"],
      Array.from({ length: 30 }, (_, i) => [i, i * 2.5, `s${i % 15}`, i * 3]),
    );
    expect(proposeRoles(table).answer).toBeUndefined();
    expect(roles(table)).toEqual({
      id: "id",
      approved_amount: "later",
      final_status: "later",
      amount: "input",
    });
  });
});

describe("reading a value as yes or no", () => {
  it("accepts a closed list of words and nothing a person would have to interpret", () => {
    const all = ["approved", "denied", "escalated"];
    expect(readsYesNo("approved", all)).toBe(true);
    expect(readsYesNo(" Denied ", all)).toBe(false);
    for (const v of ["escalated", "pending", "duplicate", "", "maybe", "n/a", "2", "yes please"]) {
      expect(readsYesNo(v, all), v).toBeUndefined();
    }
    for (const v of ["yes", "Y", "TRUE", "accepted", "allow", "granted", "pass", "ok"]) {
      expect(readsYesNo(v, [v]), v).toBe(true);
    }
    for (const v of ["no", "n", "False", "rejected", "declined", "refused", "blocked", "fail"]) {
      expect(readsYesNo(v, [v]), v).toBe(false);
    }
  });

  it("reads 1 and 0 only when the column holds nothing else", () => {
    expect(readsYesNo("1", ["0", "1"])).toBe(true);
    expect(readsYesNo("0", ["0", "1"])).toBe(false);
    expect(readsYesNo("1", ["0", "1", "2"])).toBeUndefined();
    expect(readsYesNo("1", ["1", "pending"])).toBeUndefined();
  });
});

describe("the types a map can carry", () => {
  it("names only map column types for columns it proposes as inputs", () => {
    const types: readonly ColumnType[] = ["string", "number", "boolean", "date", "text"];
    const profile = profileExport(refunds);
    for (const r of proposeRoles(refunds).roles) {
      if (r.role !== "input" && r.role !== "text" && r.role !== "later") continue;
      const type = profile.columns.find((c) => c.column === r.column)?.type;
      expect(types).toContain(type);
    }
  });
});
