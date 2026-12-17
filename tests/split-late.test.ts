import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { foldCases, parseCases } from "../src/cases/case.ts";
import { GATE_SCHEMA, type GateFile, MAP_SCHEMA } from "../src/cases/files.ts";
import { parseLock } from "../src/cases/lock.ts";
import { CLAUDE_CODE_TASK } from "../src/cases/sources/claude-code.ts";
import { freeze } from "../src/cli/freeze.ts";
import { ingest } from "../src/cli/ingest.ts";

let dir: string;
const path = (name: string) => join(dir, name);
const read = (name: string) => readFile(path(name), "utf8");
const cases = async (name: string) => foldCases(parseCases(await read(name)));
const csv = (...flags: string[]) => ingest([path("calls.csv"), "--dir", dir, ...flags]);
const session = "00000000-0000-4000-8000-000000000020";
const header = "id,at,session,command,approved\n";

beforeEach(async () => {
  dir = await mkdtemp(join(process.cwd(), "ratchet-late-"));
  const map = {
    schema: MAP_SCHEMA,
    task: CLAUDE_CODE_TASK,
    id: "id",
    at: "at",
    group: "session",
    selection: { kind: "census" },
    input: { subject: { from: "command", type: "text" } },
    answer: {
      from: "approved",
      values: { yes: true },
      route: "direct",
      source: "desk:person",
      exposed: false,
    },
  };
  await writeFile(path("map.json"), JSON.stringify(map));
  const history = Array.from(
    { length: 20 },
    (_, i) =>
      `call-${i},2025-01-${String(i + 1).padStart(2, "0")},${i === 19 ? session : i},echo ${i},yes\n`,
  );
  await writeFile(path("calls.csv"), header + history.join(""));
  const first = await csv("--json");
  expect(first.exitCode, first.output).toBe(0);
  expect(JSON.parse(first.output).split).toMatchObject({ holdout: 6, lateSealed: 0 });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function approve() {
  const gate: GateFile = {
    schema: GATE_SCHEMA,
    id: "tools",
    task: CLAUDE_CODE_TASK,
    model: "jev-1",
    question: { kind: "judge", id: "q", prompt: "Approve this command?" },
    state: { entries: [{ name: "subject", from: "subject", as: "untrusted" }] },
    reversible: true,
    floors: [],
    policy: { actAbove: 0.9 },
    promise: 0.95,
  };
  await writeFile(path("gate.json"), JSON.stringify(gate));
  const result = await freeze(["--dir", dir, "--act-above", "0.9"], {
    print() {},
    ask: async () => gate.id,
  });
  expect(result.exitCode, result.output).toBe(0);
  return parseLock(await read("gate.lock.json")).frozenAt;
}

it("appends late snapshots and answers together, counting only new cases on each import", async () => {
  const frozenAt = await approve();
  const instant = Date.parse(frozenAt);
  await writeFile(
    path("calls.csv"),
    header +
      [
        `late,${new Date(instant - 1).toISOString()},${session},secret-before,yes`,
        `unknown,,${session},secret-undated,yes`,
        `boundary,${frozenAt},${session},exact,yes`,
        `fresh,${new Date(instant + 1).toISOString()},${session},after,yes`,
        "other,2025-01-21,new-session,unrelated,yes",
      ].join("\n"),
  );
  const preview = await csv("--preview");
  expect(preview.output).toMatch(/Split: .*2 sealed in 1 group, 3 unsplit.*2 new cases joined/);
  expect(preview.output).not.toContain("secret");
  const args = [
    path("calls.csv"),
    "--map",
    path("map.json"),
    "--cases",
    path("cases.jsonl"),
    "--json",
  ];
  const result = await ingest(args);
  expect(result.exitCode, result.output).toBe(0);
  expect(JSON.parse(result.output)).toMatchObject({
    written: 10,
    split: { holdout: 2, holdoutGroups: 1, lateSealed: 2, unsplit: 3 },
  });
  const sealed = (await cases("holdout.jsonl")).slice(6);
  expect(sealed.map((c) => c.id)).toEqual(["late", "unknown"]);
  expect(sealed.every((c) => c.snapshot.split === "holdout" && c.answers[0]?.truth)).toBe(true);
  expect(await read("cases.jsonl")).not.toContain("secret");
  const open = (await cases("cases.jsonl")).slice(14);
  expect(open.map((c) => c.id)).toEqual(["boundary", "fresh", "other"]);
  expect(open.every((c) => c.snapshot.split === undefined)).toBe(true);
  expect(JSON.parse((await csv("--json")).output)).toMatchObject({
    written: 0,
    split: { holdout: 2, lateSealed: 0, unsplit: 3 },
  });
});

it("stops on a malformed, edited or unreadable lock before appending to either file", async () => {
  await writeFile(
    path("calls.csv"),
    `${header}late,2025-03-01,${session},hidden,yes\nother,,new,visible,yes`,
  );
  const before = [await read("cases.jsonl"), await read("holdout.jsonl")];
  const at = await approve();
  const lock = path("gate.lock.json");
  const edited = (await read("gate.lock.json")).replace(at, "2024-01-01T00:00:00.000Z");
  for (const bad of [edited, "{", undefined]) {
    if (bad !== undefined) await writeFile(lock, bad);
    else {
      await rm(lock);
      await mkdir(lock);
    }
    const result = await csv("--json");
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.output).error).toMatch(/gate lock.*gate\.lock\.json/i);
    expect(result.output).not.toContain("internal error");
    expect([await read("cases.jsonl"), await read("holdout.jsonl")]).toEqual(before);
  }
});

it("keeps a continuing session out of transcript previews until a call is prospective", async () => {
  const project = path("projects/demo");
  await mkdir(project, { recursive: true });
  const transcript = join(project, `${session}.jsonl`);
  const call = (id: string, timestamp: string) => {
    const head = { sessionId: session, timestamp };
    const input = { command: `echo ${id}` };
    return [
      {
        ...head,
        type: "assistant",
        message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input }] },
      },
      {
        ...head,
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: id, content: "ok" }],
        },
      },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n");
  };
  const run = (...flags: string[]) =>
    ingest(["--dir", dir, "--source", "claude-code", "--home", dir, ...flags]);
  const initial = call("toolu_hidden", "2025-02-01T00:00:00.000Z");
  await writeFile(transcript, initial);
  const preview = await run("--preview");
  expect(preview.exitCode, preview.output).toBe(0);
  expect(preview.output).toMatch(/Split of 1 new case: .*1 new case joined/);
  expect(preview.output).not.toContain("toolu_hidden");
  expect(JSON.parse((await run("--json")).output).split.lateSealed).toBe(1);
  const frozenAt = await approve();
  await writeFile(
    transcript,
    [initial, call("toolu_late", "2025-02-02T00:00:00.000Z"), call("toolu_fresh", frozenAt)].join(
      "\n",
    ),
  );
  const later = await run("--preview", "--json");
  expect(later.output).not.toContain("toolu_late");
  expect(JSON.parse(later.output)).toMatchObject({
    alreadyIngested: 1,
    preview: [{ id: "toolu_fresh" }],
    split: { holdout: 1, lateSealed: 1, unsplit: 1 },
  });
  expect((await run()).exitCode).toBe(0);
  expect((await cases("holdout.jsonl")).slice(6).map((c) => c.id)).toEqual([
    "toolu_hidden",
    "toolu_late",
  ]);
  expect((await cases("cases.jsonl")).slice(14).map((c) => c.id)).toEqual(["toolu_fresh"]);
});
