/**
 * `ratchet ingest --source claude-code`: transcripts written through the path an export is. The
 * transcripts are synthetic, generated here in the structure the real files have.
 */
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Case, foldCases, parseCases } from "../src/cases/case.ts";
import { INGEST_USAGE, ingest } from "../src/cli/ingest.ts";
import { validate } from "../src/cli/validate.ts";

let root: string;
let home: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ratchet-cc-cli-"));
  home = join(root, "claude");
  dir = join(root, "work");
  await mkdir(dir);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const SESSIONS = 22;
const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123";
const sessionId = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
/** Session `i` is active on day `i`, so the last sessions are the most recent. */
const at = (i: number, minute: number) =>
  new Date(Date.UTC(2026, 10, 1 + i, 9, minute)).toISOString();

type Entry = Record<string, unknown>;

function call(
  id: string,
  session: string,
  time: string,
  tool: string,
  input: Entry,
  beside: Entry = {
    permissionDecision: { decision: "accept", source: "config", reasonType: "classifier" },
  },
): Entry[] {
  const common = { sessionId: session, cwd: "C:\\work\\demo", isSidechain: false };
  return [
    {
      type: "assistant",
      ...common,
      timestamp: time,
      message: { role: "assistant", content: [{ type: "tool_use", id, name: tool, input }] },
    },
    {
      type: "user",
      ...common,
      timestamp: time,
      ...beside,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
    },
  ];
}

/** Two calls a session: a command whose text says which session it is, and a read. */
function session(i: number): Entry[] {
  const s = sessionId(i);
  const mark = i >= 15 ? "SEALED" : "visible";
  return [
    { type: "permission-mode", permissionMode: "auto", sessionId: s },
    ...call(
      `toolu_${i}_a`,
      s,
      at(i, 0),
      "Bash",
      { command: `echo ${mark}-${i} ${TOKEN}` },
      i === 3
        ? { permissionDecision: { decision: "accept", source: "user_temporary" } }
        : undefined,
    ),
    ...call(`toolu_${i}_b`, s, at(i, 5), "Read", { file_path: `src\\file-${i}.ts` }),
  ];
}

async function write(i: number, entries: Entry[], project = "C--work-demo"): Promise<void> {
  const folder = join(home, "projects", project);
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, `${sessionId(i)}.jsonl`),
    entries.map((e) => JSON.stringify(e)).join("\n"),
  );
}

async function history(): Promise<void> {
  for (let i = 0; i < SESSIONS; i++) await write(i, session(i));
}

const run = (...flags: string[]) =>
  ingest(["--source", "claude-code", "--home", home, "--dir", dir, ...flags]);
const file = (name: string) => readFile(join(dir, name), "utf8");
const folded = async (name: string): Promise<Case[]> => foldCases(parseCases(await file(name)));

describe("ingesting transcripts", () => {
  it("writes every call once, seals the most recent sessions, and a second run adds nothing", async () => {
    await history();
    const first = await run("--json");
    expect(first.exitCode).toBe(0);
    const summary = JSON.parse(first.output);
    expect(summary).toMatchObject({
      source: "claude-code",
      rows: 44,
      cases: 44,
      groups: 22,
      undated: 0,
      answers: 1,
      eligible: 1,
      byClass: { census: 1, blind: 0, moment: 0, consequence: 0 },
      byRoute: { direct: 1 },
      unanswered: { skipped: 0, machine: 43, noAnswer: 0 },
      rejected: 0,
      alreadyIngested: 0,
      changed: 0,
      // 44 snapshots, one answer, and two observations for each of 43 machine rulings.
      written: 131,
      newEvents: 131,
      developmentEligible: 1,
      split: { dev: 30, holdout: 14, holdoutGroups: 7, unsplit: 0, reason: "assigned" },
      selection: {
        kind: "census",
        population:
          "Claude Code tool calls with a recorded result: 44 calls in 22 sessions under 1 project, 2026-11-01 to 2026-11-22, subagent calls included",
      },
      transcripts: {
        sessions: 22,
        projects: 1,
        files: { main: 22, subagent: 0, failed: 0 },
        toolUses: 44,
        person: { approved: 1, rejected: 0 },
        machine: { "classifier accept": 43 },
        bySubject: { command: 22, path: 22 },
        subjects: { redacted: 22, truncated: 0 },
        notRead: { entries: { "permission-mode": 22 } },
      },
    });
    expect(summary.preview).toBeUndefined();
    const dev = await folded("cases.jsonl");
    const sealed = await folded("holdout.jsonl");
    expect(dev).toHaveLength(30);
    expect(sealed).toHaveLength(14);
    expect(dev.every((c) => c.snapshot.split === "dev")).toBe(true);
    expect(sealed.every((c) => c.snapshot.split === "holdout")).toBe(true);
    // Whole sessions, and the most recent ones: development precedes validation in time.
    expect(new Set(sealed.map((c) => c.snapshot.group))).toEqual(
      new Set(Array.from({ length: 7 }, (_, k) => sessionId(15 + k))),
    );
    expect(dev.map((c) => c.id).slice(0, 3)).toEqual(["toolu_0_a", "toolu_0_b", "toolu_1_a"]);
    expect(dev.find((c) => c.id === "toolu_3_a")?.answers).toMatchObject([
      { truth: true, source: "claude-code:person", route: "direct", exposed: false },
    ]);
    // A secret a command held never reaches a case file.
    const text = (await file("cases.jsonl")) + (await file("holdout.jsonl"));
    expect(text).not.toContain(TOKEN);
    expect(text).toContain("[redacted]");
    expect(await file("cases.jsonl")).not.toContain("SEALED");

    const original = await file("cases.jsonl");
    const holdout = await file("holdout.jsonl");
    const again = await run("--json");
    expect(again.exitCode).toBe(0);
    expect(JSON.parse(again.output)).toMatchObject({
      cases: 44,
      alreadyIngested: 44,
      changed: 0,
      written: 0,
      newEvents: 0,
      split: { dev: 0, holdout: 0, unsplit: 0, reason: "existing split" },
    });
    expect(await file("cases.jsonl")).toBe(original);
    expect(await file("holdout.jsonl")).toBe(holdout);
  });

  it("adds the calls made since on a later run, and leaves what the file holds as first read", async () => {
    await history();
    expect((await run()).exitCode).toBe(0);
    const original = await file("cases.jsonl");
    const holdout = await file("holdout.jsonl");
    // A week on: a new session, a new call in an old one, another in a sealed one, and an old
    // call that reads differently now (as it would after a change to the subject rules).
    await write(22, call("toolu_22_a", sessionId(22), at(22, 0), "Bash", { command: "git log" }));
    await write(0, [
      ...session(0).map((e) =>
        JSON.parse(JSON.stringify(e).replace("echo visible-0", "echo rewritten-0")),
      ),
      ...call("toolu_0_c", sessionId(0), at(23, 0), "Bash", { command: "git status" }),
    ]);
    await write(20, [
      ...session(20),
      ...call("toolu_20_c", sessionId(20), at(23, 5), "Bash", { command: "echo SEALED-late" }),
    ]);
    const later = await run("--json");
    expect(later.exitCode).toBe(0);
    expect(JSON.parse(later.output)).toMatchObject({
      cases: 47,
      alreadyIngested: 44,
      changed: 1,
      // Three new calls: a snapshot and two observations each.
      written: 9,
      // The late call of session 20 joins its session on the sealed side: a session in progress
      // at the first ingest must not leak its later calls into development.
      split: { dev: 0, holdout: 1, lateSealed: 1, unsplit: 2, reason: "existing split" },
    });
    const now = await file("cases.jsonl");
    expect(now.startsWith(original)).toBe(true);
    const sealed = await file("holdout.jsonl");
    expect(sealed.startsWith(holdout)).toBe(true);
    expect(sealed).toContain("toolu_20_c");
    expect(now).not.toContain("toolu_20_c");
    expect(now).not.toContain("rewritten-0");
    const added = (await folded("cases.jsonl")).slice(30);
    expect(added.map((c) => c.id)).toEqual(["toolu_22_a", "toolu_0_c"]);
    // Other new cases take no side: the runner tells late history from fresh decisions by time.
    expect(added.every((c) => c.snapshot.split === undefined)).toBe(true);
    expect(added[0]?.snapshot.selection.population).toContain("47 calls in 23 sessions");
    const text = (await run()).output;
    expect(text).toContain(
      "Already in the case file: 47 calls, left as first read (1 read differently now: the subject rules, the placement or the transcript changed since).",
    );
    expect(text).toContain("Kept the existing split.");
    expect(text).toContain("Appended 0 new events.");
    expect(await file("cases.jsonl")).toBe(now);
  });

  it("previews without writing, with scrubbed subjects only and never a sealed case", async () => {
    await history();
    const before = await readdir(dir);
    const preview = await run("--preview");
    expect(preview.exitCode).toBe(0);
    expect(await readdir(dir)).toEqual(before);
    expect(preview.output).toContain("Preview: 131 new events. Nothing written. New cases:");
    expect(preview.output).toContain('"id":"toolu_0_a"');
    expect(preview.output).toContain("echo visible-0 [redacted]");
    expect(preview.output).not.toContain(TOKEN);
    expect(preview.output).not.toContain("SEALED");
    expect(preview.output).toContain(
      `Next: ratchet ingest --source claude-code --home ${home} --dir ${dir}`,
    );
    const data = JSON.parse((await run("--preview", "--json")).output);
    expect(data).toMatchObject({ written: 0, newEvents: 131 });
    expect(data.preview.map((c: Case) => c.id)).toEqual(["toolu_0_a", "toolu_0_b", "toolu_1_a"]);
    expect(JSON.stringify(data)).not.toContain("SEALED");
    expect(JSON.stringify(data)).not.toContain(TOKEN);
    // After the split exists, a preview of later calls still shows none from a sealed session.
    expect((await run()).exitCode).toBe(0);
    await write(21, [
      ...session(21),
      ...call("toolu_21_c", sessionId(21), at(24, 0), "Bash", { command: "echo SEALED-next" }),
    ]);
    const later = await run("--preview");
    expect(later.output).toContain("Preview: 3 new events. Nothing written. New cases:");
    // The new call belongs to a sealed session, so it is sealed too and a preview never shows it.
    expect(later.output).toContain("1 new case joined the holdout from previously sealed groups");
    expect(later.output).not.toContain('"id":"toolu_21_c"');
    expect(later.output).not.toContain("SEALED-next");
    expect(await file("cases.jsonl")).not.toContain("toolu_21_c");
  });

  it("says in words what was read, who decided and what the cases are for", async () => {
    await history();
    const out = (await run()).output;
    const lines = out.trimEnd().split("\n");
    expect(lines[0]).toContain("22 sessions in 1 project (22 session files, 0 subagent files");
    expect(out).toContain("Tool calls: 44 cases from 44 tool_use blocks seen");
    expect(out).toContain("Subjects: command 22, path 22. 22 had a secret shape replaced");
    expect(out).toContain(
      "A person decided 1 (1 approved, 0 rejected): the only answers, source claude-code:person.",
    );
    expect(out).toContain("A machine ruled on 43: classifier accept 43.");
    expect(out).toContain("44 entries of other kinds (permission-mode 22)".replace("44", "22"));
    expect(out).toContain("Left out by options: nothing.");
    expect(out).toContain(
      "A person decided 1 of 44 calls, so these cases are a sampling frame, not a store of labels",
    );
    expect(out).toContain(
      "Import: 44 cases in 22 groups (a group is a session), 1 answer a fit can read by provenance, accuracy not yet established.",
    );
    expect(out).toContain("Selection: census (Claude Code tool calls with a recorded result: 44");
    expect(out).toContain(
      "Split of 44 new cases: 30 development (1 eligible answer), 14 sealed in 7 groups, 0 unsplit.",
    );
    expect(out).toContain("Appended 131 new events.");
    expect(lines.at(-1)).toBe(`Next: ratchet validate --dir ${dir}`);
    expect(out).not.toContain("\u001b[");
  });

  it("honours the scope flags and says what each left out", async () => {
    await history();
    await write(30, session(30), "D--other");
    const sub = join(home, "projects", "C--work-demo", sessionId(0), "subagents");
    await mkdir(sub, { recursive: true });
    await writeFile(
      join(sub, "agent-a1.jsonl"),
      call("toolu_sub", sessionId(0), at(0, 30), "Grep", { pattern: "x", path: "src" })
        .map((e) => JSON.stringify({ ...e, isSidechain: true, agentId: "a1" }))
        .join("\n"),
    );
    const json = async (...flags: string[]) =>
      JSON.parse((await run("--preview", "--json", ...flags)).output);
    expect(await json()).toMatchObject({ cases: 47, transcripts: { subagentCases: 1 } });
    expect(await json("--project", "other")).toMatchObject({
      cases: 2,
      transcripts: { leftOut: { projects: 1 } },
    });
    expect(await json("--no-subagents")).toMatchObject({
      cases: 46,
      transcripts: { subagentCases: 0, leftOut: { subagentFiles: 1 } },
    });
    expect(await json("--since", "2026-11-10", "--until", "2026-11-12")).toMatchObject({
      cases: 4,
      earliest: at(9, 0),
      latest: at(10, 5),
      transcripts: { leftOut: { outsideWindow: 43 } },
    });
    const capped = await json("--limit", "5");
    expect(capped).toMatchObject({ cases: 5, transcripts: { leftOut: { limitReached: true } } });
    expect(capped.selection.population).toContain("only the first 5 read, in session order");
    // Too few dated groups to seal any: the summary says so rather than sealing a handful.
    expect((await run("--preview", "--limit", "5")).output).toContain(
      "No holdout: 2 dated groups, fewer than the minimum of 20.",
    );
    expect(await json("--holdout-share", "0")).toMatchObject({
      split: { holdout: 0, reason: "disabled" },
    });
  });

  it("takes explicit case files in place of a directory", async () => {
    await history();
    const cases = join(root, "calls.jsonl");
    const result = await ingest(["--source=claude-code", `--home=${home}`, "--cases", cases]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain(`Next: ratchet validate --gate <gate.json> --cases ${cases}`);
    expect(foldCases(parseCases(await readFile(cases, "utf8")))).toHaveLength(30);
    expect(foldCases(parseCases(await readFile(join(root, "holdout.jsonl"), "utf8")))).toHaveLength(
      14,
    );
  });

  it("feeds the tool gate: the example gate file reads every development case", async () => {
    await history();
    await write(40, [
      ...call("toolu_40_a", sessionId(40), at(2, 30), "Bash", { command: "git push origin main" }),
      ...call("toolu_40_b", sessionId(40), at(2, 31), "Bash", { command: "rm -rf build" }),
    ]);
    expect((await run()).exitCode).toBe(0);
    await copyFile("examples/cases/agent-tool.gate.json", join(dir, "gate.json"));
    const checked = await validate(["--dir", dir, "--json", "--render", "1"]);
    expect(checked.exitCode).toBe(0);
    const v = JSON.parse(checked.output);
    expect(v.errors).toEqual([]);
    expect(v.cases).toBe(32);
    expect(v.projected).toBe(32);
    expect(v.missingInputs).toEqual([]);
    expect(v.unusedInputs).toEqual([]);
    expect(v.withoutGroup).toBe(0);
    const destructive = v.floors.find((f: { id: string }) => f.id === "destructive");
    expect(destructive).toMatchObject({ action: "review", fired: 2 });
    expect(v.rendered[0].text).toMatch(/^Agent tool call\nharness: claude-code\ntool: Bash\n/);
    expect(v.rendered[0].text).toContain("[untrusted subject]\necho visible-0 [redacted]");
  });
});

describe("usage", () => {
  it("documents the source beside the export form", async () => {
    const help = await ingest(["--help"]);
    expect(help).toEqual({ exitCode: 0, output: INGEST_USAGE });
    expect(INGEST_USAGE).toContain("ratchet ingest --source claude-code");
    for (const flag of ["--home", "--project", "--since", "--until", "--no-subagents", "--limit"]) {
      expect(INGEST_USAGE).toContain(flag);
    }
  });

  it.each([
    [["--source", "codex", "--dir", "."], /unknown --source "codex"\. Known: claude-code/],
    [["--source", "claude-code"], /--cases <path> or --dir <dir> is required/],
    [
      ["export.csv", "--source", "claude-code", "--dir", "."],
      /unexpected argument "export\.csv": --source claude-code reads transcripts/,
    ],
    [["--source", "claude-code", "--dir", ".", "--map", "m.json"], /--map does not apply/],
    [["--source", "claude-code", "--dir", ".", "--format", "csv"], /--format does not apply/],
    [["--source", "claude-code", "--dir", ".", "--skip-invalid"], /--skip-invalid does not apply/],
    [["--source", "claude-code", "--dir", ".", "--limit", "0"], /--limit must be at least 1/],
    [["--source", "claude-code", "--dir", ".", "--limit", "2.5"], /--limit must be a whole number/],
    [["--source", "claude-code", "--dir", ".", "--holdout-share", "2"], /--holdout-share/],
    [["--source", "claude-code", "--cases", "c.jsonl", "--holdout", "c.jsonl"], /different files/],
    [["export.csv", "--dir", ".", "--home", "x"], /--home needs --source claude-code/],
    [["export.csv", "--dir", ".", "--no-subagents"], /--no-subagents needs --source claude-code/],
    [["export.csv", "--dir", ".", "--limit", "3"], /--limit needs --source claude-code/],
  ])("refuses %j", async (argv, message) => {
    const result = await ingest(argv);
    expect(result.exitCode).toBe(2);
    expect(result.output).toMatch(message);
  });

  it("fails as a usage error, writing nothing, when the scope cannot be read", async () => {
    const missing = await run();
    expect(missing.exitCode).toBe(2);
    expect(missing.output).toMatch(/no Claude Code transcripts: cannot read .*projects/);
    await history();
    for (const flags of [
      ["--since", "last week"],
      ["--until", "2026-11-12T10:00"],
      ["--since", "2026-11-12", "--until", "2026-11-12"],
      ["--project", " "],
    ]) {
      const result = await run(...flags);
      expect(result.exitCode).toBe(2);
    }
    expect(await readdir(dir)).toEqual([]);
    const asJson = await run("--since", "soon", "--json");
    expect(asJson.exitCode).toBe(2);
    expect(JSON.parse(asJson.output).error).toMatch(/--since must be an ISO 8601 date/);
  });

  it("refuses a case file it cannot trust before reading any transcript", async () => {
    await writeFile(join(dir, "cases.jsonl"), "not a case file\n");
    const result = await run();
    expect(result.exitCode).toBe(2);
    expect(result.output).toMatch(/malformed case line/);
  });
});
