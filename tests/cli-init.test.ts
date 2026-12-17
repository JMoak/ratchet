import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CaseError, foldCases } from "../src/cases/case.ts";
import { type GateFile, type MapFile, PLACEHOLDER } from "../src/cases/files.ts";
import { compileGateFile, parseGateFile } from "../src/cases/gatefile.ts";
import { applyMap, parseMapFile } from "../src/cases/map.ts";
import { profileExport, proposeRoles } from "../src/cases/profile.ts";
import { type ExportTable, readExport } from "../src/cases/read.ts";
import { validateGate } from "../src/cases/validate.ts";
import { ingest } from "../src/cli/ingest.ts";
import { INIT_USAGE, init, PROFILE_FILE, scaffold } from "../src/cli/init.ts";
import { validate } from "../src/cli/validate.ts";
import { type Rand, rng } from "../src/math.ts";

const EXPORT = "examples/cases/refunds.csv";
const PEOPLE = ["agent:amira", "agent:tomas", "agent:wen"];

let dir: string;
const path = (name: string) => join(dir, name);
const readJson = async (name: string) => JSON.parse(await readFile(path(name), "utf8")) as unknown;
const writeJson = (name: string, value: unknown) => writeFile(path(name), JSON.stringify(value));
const readMap = async () => parseMapFile(await readJson("map.json"));
const readGate = async () => parseGateFile(await readJson("gate.json"));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ratchet-init-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** What a person does to a scaffolded answer mapping once they have been asked. */
function answered(map: MapFile, changes: Partial<NonNullable<MapFile["answer"]>>): MapFile {
  const { unsorted: _unsorted, ...answer } = map.answer as NonNullable<MapFile["answer"]>;
  return { ...map, answer: { ...answer, ...changes } };
}

describe("ratchet init on the refund export", () => {
  it("writes a map and a gate that pass the strict parsers and propose what the generator implies", async () => {
    const result = await init([EXPORT, "--dir", dir]);
    expect(result.exitCode).toBe(0);
    expect((await readdir(dir)).sort()).toEqual(["gate.json", "map.json", PROFILE_FILE]);

    const map = await readMap();
    const example = JSON.parse(await readFile("examples/cases/map.json", "utf8")) as MapFile;
    expect(map).toMatchObject({
      task: "refunds",
      id: "request_id",
      at: "requested_at",
      group: "customer_id",
      answer: {
        from: "decision",
        values: { approved: true, denied: false },
        unsorted: ["escalated"],
        at: "decided_at",
        source: "export:refunds",
        route: "direct",
        by: { from: "decided_by", person: [] },
      },
      observations: [{ property: "reversed", from: "reversed", type: "boolean" }],
    });
    // The same inputs, read as the same types, as the map a person wrote for this export.
    expect(map.input).toEqual(example.input);
    expect(map.answer?.skip).toBeUndefined();

    const gate = await readGate();
    expect(gate).toMatchObject({
      id: "refunds",
      task: "refunds",
      question: { kind: "judge", id: "refunds.question" },
      floors: [],
      reversible: false,
      policy: { actAbove: 0.95 },
      promise: 0.95,
      plan: { maxPerGroup: 1 },
    });
    expect(gate.model).toBeUndefined();
    expect(gate.question.prompt.startsWith(PLACEHOLDER)).toBe(true);
    expect(gate.question.prompt).toContain('yes must mean decision is "approved"');
    expect(gate.question.prompt).toContain('no must mean "denied"');
    expect(gate.state.entries).toEqual([
      {
        name: "purchased_at to requested_at",
        as: "digest",
        op: "days",
        from: "purchased_at",
        to: "requested_at",
      },
      expect.objectContaining({ name: "amount", as: "digest", op: "band", from: "amount" }),
      { name: "plan", as: "field", from: "plan" },
      expect.objectContaining({ name: "prior_refunds", as: "digest", op: "band" }),
      { name: "reason", as: "untrusted", from: "reason", maxChars: 1000 },
    ]);
    // No number and no date reaches the state as written, and no free text as a trusted field.
    for (const e of gate.state.entries) {
      const type = map.input[e.from]?.type;
      if (e.as === "field") expect(["string", "boolean"]).toContain(type);
      if (e.as === "untrusted") expect(type).toBe("text");
      if (type === "number" || type === "date") expect(e.as).toBe("digest");
    }
    // A band per value where there are few, so the policy's "at most two" is not blurred away.
    expect(gate.state.entries[3]).toMatchObject({
      bands: [
        { upTo: 0, label: "0 or less" },
        { upTo: 1, label: "over 0 through 1" },
        { upTo: 2, label: "over 1 through 2" },
        { upTo: 3, label: "over 2 through 3" },
        { upTo: 4, label: "over 3 through 4" },
      ],
      above: "over 4",
    });
    expect(gate.notes).toContain("Left out of the state: currency.");
    expect(() => compileGateFile(gate)).not.toThrow();

    const profile = (await readJson(PROFILE_FILE)) as Record<string, unknown>;
    expect(profile).toMatchObject({
      schema: "ratchet.profile/1",
      export: "refunds.csv",
      rows: 600,
      proposals: { id: "request_id", answer: "decision" },
    });
  });

  it("never declares how the cases were selected or whether the answers were given unaided", async () => {
    await init([EXPORT, "--dir", dir]);
    const map = await readMap();
    expect(map.selection).toEqual({ kind: "unknown" });
    expect(map.answer?.exposed).toBe("unknown");
  });

  it("fails only for the reasons it gives, and passes once a person has answered them", async () => {
    const first = await init([EXPORT, "--dir", dir, "--json"]);
    const report = JSON.parse(first.output);
    expect(report.open.map((o: { path: string }) => o.path)).toEqual([
      "selection.kind",
      "answer.exposed",
      "answer.unsorted",
      "answer.by.person",
      "question.prompt",
    ]);
    const scaffolded = await readMap();
    const preview = async (map: MapFile) => {
      await writeJson("map.json", map);
      const result = await ingest([EXPORT, "--dir", dir, "--preview", "--json"]);
      return { exitCode: result.exitCode, summary: JSON.parse(result.output) };
    };

    // As written: ingest refuses, naming the one unsorted value, and writes nothing.
    const refused = await ingest([EXPORT, "--dir", dir]);
    expect(refused.exitCode).toBe(2);
    expect(refused.output).toContain('1 unsorted answer value ("escalated")');
    expect((await readdir(dir)).sort()).toEqual(["gate.json", "map.json", PROFILE_FILE]);

    // Sorted, with nobody yet named a person: ingest refuses again, naming the column, because
    // an empty list would read every row as a machine's and write 600 cases with no answer.
    const sorted = answered(scaffolded, { skip: ["escalated"] });
    await writeJson("map.json", sorted);
    const nobody = await ingest([EXPORT, "--dir", dir, "--preview"]);
    expect(nobody.exitCode).toBe(2);
    expect(nobody.output).toContain("answer.by.person is empty");
    expect(nobody.output).toContain('"decided_by"');

    // The people named, the two facts still undeclared: answers are counted and none can fit.
    const peopled = answered(sorted, { by: { from: "decided_by", person: PEOPLE } });
    expect((await preview(peopled)).summary).toMatchObject({
      answers: 393,
      eligible: 0,
      selection: { kind: "unknown" },
      byClass: { moment: 393, census: 0, blind: 0 },
      unanswered: { skipped: 149, machine: 58 },
    });

    // One fact declared is not enough; it takes both.
    const unaided = answered(peopled, { exposed: false });
    expect((await preview(unaided)).summary).toMatchObject({
      eligible: 0,
      byClass: { census: 393, moment: 0 },
    });
    const census = { ...peopled, selection: { kind: "census" as const } };
    expect((await preview(census)).summary).toMatchObject({ eligible: 0 });
    const declared: MapFile = { ...unaided, selection: { kind: "census", population: "All" } };
    expect((await preview(declared)).summary).toMatchObject({
      answers: 393,
      eligible: 393,
      split: { dev: 472, holdout: 128 },
    });

    // Ingested, the gate fails validation for the unwritten question and nothing else.
    await writeJson("map.json", declared);
    expect((await ingest([EXPORT, "--dir", dir])).exitCode).toBe(0);
    const draft = await validate(["--dir", dir, "--json"]);
    expect(draft.exitCode).toBe(1);
    const errors = JSON.parse(draft.output).errors as string[];
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("question.prompt still holds the placeholder");
    expect(JSON.parse(draft.output)).toMatchObject({ projectionErrors: 0, missingInputs: [] });

    const gate = await readGate();
    await writeJson("gate.json", {
      ...gate,
      question: { ...gate.question, prompt: "Should the desk approve this refund?" },
    } satisfies GateFile);
    const written = await validate(["--dir", dir, "--json"]);
    expect(written.exitCode).toBe(0);
    expect(JSON.parse(written.output)).toMatchObject({ errors: [], cases: 472, projected: 472 });
  });

  it("leaves a gate that passes validation with the two facts still unknown: they cost evidence, not validity", async () => {
    await init([EXPORT, "--dir", dir]);
    const map = await readMap();
    await writeJson(
      "map.json",
      answered(map, { skip: ["escalated"], by: { from: "decided_by", person: PEOPLE } }),
    );
    const imported = await ingest([EXPORT, "--dir", dir]);
    expect(imported.exitCode).toBe(0);
    expect(imported.output).toContain("0 answers a fit can read by provenance");
    expect(imported.output).toContain("Selection is unknown. No bar will be fitted on these rows.");
    expect(imported.output).toContain("Moment answers are counted and never fitted on.");
    const errors = JSON.parse((await validate(["--dir", dir, "--json"])).output).errors as string[];
    expect(errors).toEqual([expect.stringContaining("question.prompt")]);
  });
});

describe("what ratchet init prints", () => {
  it("shows each guess with its reason, then what it would not guess and what leaving it costs", async () => {
    const { output } = await init([EXPORT, "--dir", dir]);
    const lines = output.split("\n");
    expect(lines[0]).toBe(`Read 600 rows and 13 columns from ${EXPORT}.`);
    expect(lines[1]).toBe(`Wrote map.json, gate.json and profile.json to ${dir}.`);
    expect(output).toContain("Each line is a guess and its reason");
    expect(output).toMatch(/\| request_id +\| id +\| unique and filled on all 600 rows/);
    expect(output).toMatch(/\| reversed +\| recorded later +\| named like an outcome/);
    expect(output).toMatch(/\| amount +\| band +\| 45 or less \/ over 45 through 200/);
    expect(output).toMatch(/\| currency +\| left out +\| one value on every row/);

    // The two declarations: what leaving each costs, and what each honest answer earns.
    expect(output).toContain('1. map.json selection.kind is "unknown"');
    expect(output).toContain(
      "Left as it is: no act bar is fitted on these rows and no grade reads them.",
    );
    for (const kind of ['"census": every decision', '"random": a uniform', '"targeted": chosen']) {
      expect(output).toContain(kind);
    }
    expect(output).toContain('"unknown": nobody can say. Leave it.');
    expect(output).toContain('2. map.json answer.exposed is "unknown"');
    expect(output).toContain(
      "Left as it is: every answer is a moment label, which is counted, never fitted on and read by no grade.",
    );
    expect(output).toContain("false: they decided unaided.");
    expect(output).toContain("true: they saw a suggestion first.");
    expect(output).toContain('answer.route is "direct"');

    expect(output).toContain('3. map.json answer.unsorted is ["escalated"]');
    expect(output).toContain('In the export: "escalated" 149.');
    expect(output).toContain('"approved" true (241), "denied" false (210)');
    expect(output).toContain("4. map.json answer.by.person is []");
    expect(output).toContain('"rule:auto-approve" 58');
    expect(output).toContain("5. gate.json question.prompt is a placeholder");

    // It ends with the person's five decisions, in order, one line each, then the next command.
    const tail = lines.slice(lines.indexOf("Yours to decide, in this order:"));
    expect(tail.map((l) => l.slice(0, 28))).toEqual([
      "Yours to decide, in this ord",
      "1. What the gate may do, and",
      "2. What a wrong act costs ag",
      "3. How the answers were give",
      "4. Which evidence a model is",
      "5. Each floor: the cases tha",
      "",
      "Next: ratchet ingest example",
      "",
    ]);
    expect(tail[7]).toBe(`Next: ratchet ingest ${EXPORT} --dir ${dir} --preview`);
    // Plain text: no colour codes.
    expect(output).not.toContain("\u001b[");
  });

  it("prints the profile, the proposals and what is left as one object with --json", async () => {
    const result = await init([EXPORT, "--dir", dir, "--json"]);
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.output);
    expect(report).toMatchObject({
      export: EXPORT,
      format: "csv",
      rows: 600,
      dir,
      task: "refunds",
      files: { map: path("map.json"), gate: path("gate.json"), profile: path(PROFILE_FILE) },
      profile: { schema: "ratchet.profile/1", rows: 600 },
      proposals: { id: "request_id", time: "requested_at", group: "customer_id" },
      next: `ratchet ingest ${EXPORT} --dir ${dir} --preview`,
    });
    expect(report.profile.columns).toHaveLength(13);
    expect(report.proposals.roles).toHaveLength(13);
    expect(report.decisions).toHaveLength(5);
    expect(report.evidence.map((e: { shown: string }) => e.shown)).toEqual([
      "operand",
      "days",
      "band",
      "left out",
      "field",
      "band",
      "untrusted",
    ]);
    const [selection, exposed] = report.open;
    expect(selection).toMatchObject({
      file: "map.json",
      path: "selection.kind",
      written: "unknown",
    });
    expect(Object.keys(selection.answers)).toEqual([
      '"census"',
      '"random"',
      '"targeted"',
      '"unknown"',
    ]);
    expect(exposed).toMatchObject({ path: "answer.exposed", written: "unknown" });
    expect(Object.keys(exposed.answers)).toEqual(["false", "true", '"unknown"']);
    for (const item of report.open) {
      expect(item.ask.endsWith("?")).toBe(true);
      expect(item.left.length).toBeGreaterThan(20);
    }
  });

  it("writes no declaration a file's own columns suggest, however plainly they read", async () => {
    const header = "id,created_at,selection,sampling,exposed,model_suggestion,amount,approved\n";
    const rows = Array.from(
      { length: 30 },
      (_, i) =>
        `r${i},2026-02-${String(1 + (i % 27)).padStart(2, "0")},census,all decisions,false,,${i},${i % 2 ? "yes" : "no"}`,
    );
    await writeFile(path("census.csv"), header + rows.join("\n"));
    const result = await init([path("census.csv"), "--dir", path("out"), "--json"]);
    expect(result.exitCode).toBe(0);
    const map = parseMapFile(JSON.parse(await readFile(path("out/map.json"), "utf8")));
    expect(map.selection).toEqual({ kind: "unknown" });
    expect(map.answer).toMatchObject({
      from: "approved",
      values: { yes: true, no: false },
      exposed: "unknown",
      route: "direct",
    });
    expect(map.answer?.unsorted).toBeUndefined();
    const open = JSON.parse(result.output).open.map((o: { path: string }) => o.path);
    expect(open).toEqual(["selection.kind", "answer.exposed", "question.prompt"]);
  });

  it("leaves every value that is not plainly yes or no unsorted, an empty cell included", async () => {
    const header = "id,status,team\n";
    const vocabulary = ["billing", "technical", "", "ok"];
    const rows = Array.from({ length: 24 }, (_, i) => `r${i},${vocabulary[i % 4]},t${i % 2}`);
    await writeFile(path("triage.csv"), header + rows.join("\n"));
    const result = await init([path("triage.csv"), "--dir", path("out")]);
    expect(result.exitCode).toBe(0);
    const map = parseMapFile(JSON.parse(await readFile(path("out/map.json"), "utf8")));
    expect(map.answer).toMatchObject({
      from: "status",
      values: { ok: true },
      unsorted: ["billing", "technical", ""],
    });
    expect(result.output).toContain('In the export: "billing" 6, "technical" 6, (empty) 6.');
    expect(result.output).toContain("Note: No group proposed.");
  });

  it("says so when no column reads as the answer, and still scaffolds", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => `r${i},${i * 3},${i % 2 ? "pro" : "free"}`);
    await writeFile(path("plain.csv"), `id,amount,plan\n${rows.join("\n")}`);
    const result = await init([path("plain.csv"), "--dir", path("out")]);
    expect(result.exitCode).toBe(0);
    const map = parseMapFile(JSON.parse(await readFile(path("out/map.json"), "utf8")));
    expect(map.answer).toBeUndefined();
    expect(map.selection.kind).toBe("unknown");
    expect(result.output).toContain("map.json answer is absent");
    expect(result.output).not.toContain("answer.exposed is");
    const gate = parseGateFile(JSON.parse(await readFile(path("out/gate.json"), "utf8")));
    expect(gate.question.prompt).not.toContain("must mean");
  });
});

describe("ratchet init files and flags", () => {
  it("refuses to replace any of its files without --force, and writes nothing when it refuses", async () => {
    expect((await init([EXPORT, "--dir", dir])).exitCode).toBe(0);
    await writeJson("map.json", { edited: true });
    const again = await init([EXPORT, "--dir", dir]);
    expect(again.exitCode).toBe(2);
    expect(again.output).toContain("map.json, gate.json, profile.json already exist");
    expect(again.output).toContain("--force");
    expect(await readJson("map.json")).toEqual({ edited: true });

    const partial = path("partial");
    await init([EXPORT, "--dir", partial]);
    await rm(join(partial, "map.json"));
    await rm(join(partial, PROFILE_FILE));
    const refused = await init([EXPORT, "--dir", partial]);
    expect(refused.exitCode).toBe(2);
    expect(refused.output).toContain("gate.json already exists");
    expect(await readdir(partial)).toEqual(["gate.json"]);

    expect((await init([EXPORT, "--dir", dir, "--force"])).exitCode).toBe(0);
    expect((await readMap()).task).toBe("refunds");
  });

  it("writes again into a directory that exists, however its path is spelled", async () => {
    // A path that climbs out of the working directory, as a person types one. Bun 1.3 on Windows
    // reports EEXIST for such a directory when it exists; vitest runs under Node, which does not,
    // so this pins the behaviour and the resolve() in init is what keeps it true under Bun.
    const climbing = relative(process.cwd(), dir);
    expect((await init([EXPORT, "--dir", climbing])).exitCode).toBe(0);
    const again = await init([EXPORT, "--dir", climbing, "--force"]);
    expect(again.exitCode).toBe(0);
    expect(again.output).toContain(`Wrote map.json, gate.json and profile.json to ${climbing}.`);
  });

  it("creates the directory, and takes the task from --task or the file's name", async () => {
    const nested = path("a/b");
    const named = await init([EXPORT, "--dir", nested, "--task", "refund.approve"]);
    expect(named.exitCode).toBe(0);
    const map = parseMapFile(JSON.parse(await readFile(join(nested, "map.json"), "utf8")));
    const gate = parseGateFile(JSON.parse(await readFile(join(nested, "gate.json"), "utf8")));
    expect(map.task).toBe("refund.approve");
    expect(gate).toMatchObject({
      id: "refund.approve",
      task: "refund.approve",
      question: { id: "refund.approve.question" },
    });

    await writeFile(path("My Export (1).csv"), "id,plan\na,pro\nb,free\n");
    const spaced = await init([path("My Export (1).csv"), "--dir", path("spaced"), "--json"]);
    expect(spaced.exitCode).toBe(0);
    expect(JSON.parse(spaced.output)).toMatchObject({
      task: "My-Export-1",
      next: `ratchet ingest "${path("My Export (1).csv")}" --dir ${path("spaced")} --preview`,
    });
  });

  it("reads JSON Lines, names nested values by pointer, and carries --format into the next command", async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({
      id: i + 1,
      opened_at: `2026-03-${String(1 + (i % 28)).padStart(2, "0")}T10:00:00Z`,
      customer: { id: `c${i % 9}`, plan: i % 2 ? "pro" : "free" },
      tags: ["a"],
      amount: i * 7.5,
      message: `Please look at order ${i}, it arrived broken and late.`,
      decision: i % 3 ? "approved" : "denied",
    }));
    await writeFile(path("cases.txt"), rows.map((r) => JSON.stringify(r)).join("\n"));
    const result = await init([path("cases.txt"), "--dir", path("out"), "--format", "jsonl"]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("--format jsonl --preview");
    expect(result.output).toMatch(/\| tags +\| not used +\| holds a list or an object/);
    const map = parseMapFile(JSON.parse(await readFile(path("out/map.json"), "utf8")));
    expect(map).toMatchObject({
      id: "id",
      at: "opened_at",
      group: "/customer/id",
      input: {
        "customer.plan": { from: "/customer/plan", type: "string" },
        amount: { from: "amount", type: "number" },
        message: { from: "message", type: "text" },
      },
      answer: { from: "decision", values: { approved: true, denied: false } },
    });
    expect(Object.keys(map.input)).toEqual(["customer.plan", "amount", "message"]);
    const table = readExport(await readFile(path("cases.txt"), "utf8"), "jsonl");
    const { summary } = applyMap(table, map);
    expect(summary).toMatchObject({ cases: 30, groups: 9, answers: 30, rejected: 0 });
  });

  it("turns bad usage and unreadable input into exit 2, as one JSON object under --json", async () => {
    await writeFile(path("empty.csv"), "id,plan\n");
    await writeFile(path("noid.csv"), "plan,amount\npro,1\npro,1\n");
    await writeFile(path("bare.csv"), "id\na\nb\n");
    await writeFile(path("broken.csv"), 'id,plan\na,"unterminated\n');
    for (const [args, message] of [
      [[], "missing <export> path"],
      [[EXPORT], "--dir is required"],
      [[EXPORT, "extra", "--dir", dir], 'unexpected argument "extra"'],
      [[EXPORT, "--dir", dir, "--live"], "unknown flag --live"],
      [[EXPORT, "--dir", dir, "--format", "xml"], "--format must be csv or jsonl"],
      [[path("missing.csv"), "--dir", dir], "export not found or unreadable"],
      [[path("notes.txt"), "--dir", dir], "unknown export extension"],
      [[EXPORT, "--dir", dir, "--task", "adhoc:x"], "--task must be one line"],
      [[path("empty.csv"), "--dir", dir], "the export has no rows"],
      [[path("noid.csv"), "--dir", dir], "no column can serve as a case id"],
      [[path("bare.csv"), "--dir", dir], "nothing is left to show a model"],
      [[path("broken.csv"), "--dir", dir], "unterminated quoted field"],
    ] as const) {
      const result = await init(args);
      expect(result.exitCode, message).toBe(2);
      expect(result.output).toContain(message);
      expect(result.output).toContain("ratchet help init");
      expect(result.output).not.toContain("internal error");
      const json = await init([...args, "--json"]);
      expect(json.exitCode).toBe(2);
      expect(JSON.parse(json.output).error).toContain(message);
    }
    // A refused run leaves no half-written directory behind.
    expect(await readdir(dir)).not.toContain("map.json");
    expect(await init(["--help"])).toEqual({ exitCode: 0, output: INIT_USAGE });
    expect(INIT_USAGE).toContain('written as "unknown"');
  });
});

// ---------------------------------------------------------------------------
// Any export: the scaffold parses, rejects no row, projects every case, and is refused only for
// the reasons init gives. Seeded, so a failure names its table.
// ---------------------------------------------------------------------------

const DAY = 86_400_000;
const NAMES = [
  "amount",
  "Total Amount",
  "plan",
  "notes",
  "reason",
  "a to b",
  "amount (2)",
  "prior refunds",
  "délai",
  "x",
  "updated_at",
  "purchased_at",
  "due date",
  "is_vip",
  "reversed",
  "comment",
  "zip",
  "account_id",
  "resolution",
  "closed_at",
  "decision_note",
  "outcome",
  "score",
  "created",
];

function randomExport(rand: Rand): string {
  const n = 12 + Math.floor(rand() * 60);
  const one = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const start = Date.UTC(2026, 0, 1);
  const stamp = (i: number, shift: number): string =>
    new Date(start + i * DAY + shift * DAY + Math.floor(rand() * DAY)).toISOString();
  const columns: { name: string; make: (i: number) => string }[] = [
    { name: one(["id", "ticket_id", "ref", "Case Number"]), make: (i) => `K${i}` },
  ];
  if (rand() < 0.7) {
    const gaps = rand() < 0.3;
    columns.push({
      name: one(["created_at", "requested_at", "submitted", "timestamp", "decided_at"]),
      make: (i) => (gaps && i % 11 === 3 ? "" : stamp(i, 0)),
    });
  }
  if (rand() < 0.6) {
    columns.push({
      name: one(["customer_id", "account", "user id"]),
      make: () => `G${Math.floor((rand() * n) / 3)}`,
    });
  }
  if (rand() < 0.8) {
    const vocabulary = one([
      ["approved", "denied"],
      ["approved", "denied", "escalated"],
      ["yes", "no", ""],
      ["true", "false"],
      ["1", "0"],
      ["accept", "reject", "pending", "duplicate"],
      ["billing", "technical", "sales"],
      ["Approved", " denied "],
    ]);
    columns.push({
      name: one(["decision", "status", "approved", "result", "verdict"]),
      make: () => one(vocabulary),
    });
  }
  if (rand() < 0.5) {
    columns.push({
      name: one(["decided_by", "reviewer", "agent"]),
      make: () => one(["ana", "raj", "bot:auto"]),
    });
  }
  const kinds: ((i: number) => string)[] = [
    () => (rand() * 1000).toFixed(2),
    () => (rand() < 0.2 ? "" : (rand() * 50 - 25).toFixed(1)),
    () => String(Math.floor(rand() * 4)),
    () => "5",
    () => (rand() < 0.5 ? "" : "7"),
    () => one(["free", "pro", "team"]),
    () => "USD",
    (i) => `SKU-${i}`,
    (i) => `00${i}`,
    () => one(["true", "false"]),
    () => one(["yes", "no", ""]),
    () => one(["0", "1"]),
    (i) => stamp(i, -20),
    (i) => stamp(i, 3),
    (i) => (i % 3 === 0 ? stamp(i, 5) : ""),
    (i) => stamp(i, i % 2 ? 2 : -2).slice(0, 10),
    (i) => `Order ${i} arrived late, "damaged", and nobody answered.\nPlease help.`,
    () => one(["Wrong size", "Too slow, gave up", "Changed my mind about this one entirely"]),
    (i) => `0${1 + (i % 9)}/02/2026`,
    (i) => (i % 2 ? "2026-01-05" : "n/a"),
    () => "$1,234.00",
    () => "",
    (i) => (i % 4 === 0 ? "D1" : ""),
    (i) => `2026-01-0${1 + (i % 9)} 10:00:00`,
  ];
  const free = NAMES.filter(() => rand() < 0.3).slice(0, 8);
  for (const name of free.length > 0 ? free : ["amount"]) columns.push({ name, make: one(kinds) });
  const cell = (s: string): string => (/[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);
  const lines = [columns.map((c) => cell(c.name)).join(",")];
  for (let i = 0; i < n; i++) lines.push(columns.map((c) => cell(c.make(i))).join(","));
  return `${lines.join("\n")}\n`;
}

/** Sort every unsorted value and name every decider a person, with no judgement at all. */
function finish(map: MapFile, table: ExportTable): MapFile {
  const a = map.answer;
  if (a === undefined) return map;
  const { unsorted = [], by, ...rest } = a;
  const none = Object.keys(a.values).length === 0;
  return {
    ...map,
    answer: {
      ...rest,
      values: none ? { [unsorted[0] as string]: true } : a.values,
      skip: none ? unsorted.slice(1) : unsorted,
      ...(by !== undefined
        ? {
            by: {
              from: by.from,
              person: [
                ...new Set(table.rows.map((r) => String(r.values[by.from] ?? "").trim())),
              ].filter((v) => v !== ""),
            },
          }
        : {}),
    },
  };
}

describe("a scaffold from any export", () => {
  it("parses, rejects no row, projects every case and fails validation only for the placeholder", () => {
    const rand = rng(20261217);
    let built = 0;
    let withAnswer = 0;
    for (let round = 0; round < 150; round++) {
      const text = randomExport(rand);
      const table = readExport(text, "csv");
      const where = `round ${round}\n${text.split("\n").slice(0, 3).join("\n")}`;
      let made: ReturnType<typeof scaffold>;
      try {
        made = scaffold(profileExport(table), proposeRoles(table), {
          task: "t",
          source: "random.csv",
        });
      } catch (e) {
        // The only refusal: nothing left to show. Never a crash, and an id always exists here.
        expect(e, where).toBeInstanceOf(CaseError);
        expect((e as Error).message, where).toContain("nothing is left to show a model");
        continue;
      }
      built++;
      const map = parseMapFile(JSON.parse(JSON.stringify(made.map)));
      const gate = parseGateFile(JSON.parse(JSON.stringify(made.gate)));
      expect(map.selection, where).toEqual({ kind: "unknown" });
      expect(gate, where).toMatchObject({ floors: [], reversible: false, promise: 0.95 });
      if (map.answer !== undefined) {
        withAnswer++;
        expect(map.answer, where).toMatchObject({ exposed: "unknown", route: "direct" });
        expect(map.answer.skip, where).toBeUndefined();
        if (map.answer.by !== undefined) expect(map.answer.by.person, where).toEqual([]);
        // Only words on the closed list are sorted; everything else waits for a person.
        for (const v of Object.keys(map.answer.values)) {
          expect(v.toLowerCase(), where).toMatch(
            /^(approved|denied|yes|no|true|false|1|0|accept|reject)$/,
          );
        }
        if ((map.answer.unsorted ?? []).length > 0) {
          expect(() => applyMap(table, map), where).toThrow(/unsorted answer value/);
        }
      }
      const { events, summary } = applyMap(table, finish(map, table));
      expect(summary.rejected, where).toBe(0);
      expect(summary.cases, where).toBe(table.rows.length);
      expect(summary.eligible, where).toBe(0);
      const cases = foldCases(events);
      const compiled = compileGateFile(gate);
      for (const c of cases) expect(() => compiled.project(c.snapshot.input), where).not.toThrow();
      const { errors, missingInputs } = validateGate(compiled, cases);
      expect(missingInputs, where).toEqual([]);
      expect(errors, where).toEqual([expect.stringContaining("question.prompt still holds")]);
      // No raw number or date is shown, and nothing proposed as recorded later is an input.
      for (const e of gate.state.entries) {
        const type = map.input[e.from]?.type;
        if (type === "number" || type === "date") expect(e.as, where).toBe("digest");
        if (type === "text") expect(e.as, where).toBe("untrusted");
      }
    }
    // The generator has to exercise the scaffold, not only its refusal.
    expect(built).toBeGreaterThan(120);
    expect(withAnswer).toBeGreaterThan(60);
  });
});
