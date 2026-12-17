import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CASE_SCHEMA,
  type CaseAnswer,
  type CaseSnapshot,
  serializeCase,
} from "../src/cases/case.ts";
import { GATE_SCHEMA, type GateFile } from "../src/cases/files.ts";
import { compileGateFile } from "../src/cases/gatefile.ts";
import { VALIDATE_USAGE, validate } from "../src/cli/validate.ts";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, readFile: vi.fn(fs.readFile), realpath: vi.fn(fs.realpath) };
});

const file: GateFile = {
  schema: GATE_SCHEMA,
  task: "refund.approve",
  id: "refund",
  question: { id: "approve", kind: "judge", prompt: "Approve the refund?" },
  state: {
    title: "Refund",
    entries: [
      { name: "plan", as: "field", from: "plan" },
      { name: "reason", as: "untrusted", from: "reason" },
    ],
  },
  floors: [
    {
      id: "check-free",
      action: "review",
      on: "plan",
      when: { op: "eq", value: "free" },
      why: "Confirm eligibility.",
    },
  ],
  reversible: true,
  policy: { actAbove: 0.9 },
  promise: 0.95,
};

const snapshot: CaseSnapshot = {
  schema: CASE_SCHEMA,
  kind: "snapshot",
  id: "r1",
  task: file.task,
  at: null,
  selection: { kind: "census" },
  input: { plan: "free", reason: "Wrong\nplan.", currency: "USD" },
};
const answer: CaseAnswer = {
  schema: CASE_SCHEMA,
  kind: "answer",
  id: snapshot.id,
  task: file.task,
  at: null,
  route: "direct",
  exposed: false,
  source: "desk:agent",
  truth: true,
};
const cases = [snapshot, answer].map(serializeCase).join("\n");

let dir: string;
let explicit: string[];
beforeEach(async () => {
  dir = await mkdtemp(join(process.cwd(), "ratchet-validate-"));
  explicit = ["--gate", join(dir, "gate.json"), "--cases", join(dir, "cases.jsonl")];
  await writeFile(join(dir, "gate.json"), JSON.stringify(file));
  await writeFile(join(dir, "cases.jsonl"), cases);
  await writeFile(join(dir, "holdout.jsonl"), "sealed and deliberately invalid");
  vi.mocked(readFile).mockClear();
});

afterEach(async () => {
  await rm(dir, { force: true, recursive: true });
});

describe("ratchet validate", () => {
  it("shows help without reading inputs", async () => {
    expect(await validate(["-h"])).toEqual({ exitCode: 0, output: VALIDATE_USAGE });
    expect(readFile).not.toHaveBeenCalled();
  });

  it("reads just the gate and development cases, with warnings alone exiting zero", async () => {
    const result = await validate(["--dir", dir]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("mostly acted");
    expect(result.output).toContain("true 1");
    expect(result.output).toContain("leave 0 for the oracle");
    expect(result.output).toContain("1 without a group");
    expect(result.output).toContain("Unused inputs: currency");
    expect(result.output).not.toContain("Wrong");
    expect(vi.mocked(readFile).mock.calls.map(([path]) => basename(String(path)))).toEqual([
      "gate.json",
      "cases.jsonl",
    ]);
  });

  it("supports explicit paths, prints one JSON object and preserves oracle text", async () => {
    const result = await validate([...explicit, "--render=3", "--json"]);
    expect(result.exitCode).toBe(0);
    const text = compileGateFile(file).project(snapshot.input).text;
    expect(JSON.parse(result.output)).toMatchObject({
      errors: [],
      warnings: [expect.stringContaining("mostly acted")],
      floors: [{ id: "check-free", fired: 1, answered: 1, answers: { true: 1 } }],
      rendered: [{ id: snapshot.id, text }],
    });
    expect((await validate([...explicit, "--render", "1"])).output).toContain(text);
  });

  it("prints errors before warnings, floors and information, and returns the same counts in JSON", async () => {
    const bad = serializeCase({ ...snapshot, id: "r2", input: { plan: 5, reason: null } });
    await writeFile(join(dir, "cases.jsonl"), `${cases}\n${bad}`);
    const { exitCode, output } = await validate(explicit);
    expect(exitCode).toBe(1);
    expect(output).toMatch(
      /^Error: .*asWritten.*\nWarning: .*\n\| Floor[\s\S]*1 of 2 development cases/,
    );
    const result = await validate(["--dir", dir, "--json"]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.output)).toMatchObject({
      cases: 2,
      projectionErrors: 1,
      errors: [expect.stringContaining("r2")],
    });
  });

  it("reports all draft problems as validation failures and never accepts support from a file", async () => {
    await writeFile(
      join(dir, "gate.json"),
      JSON.stringify({ ...file, mode: "enforce", support: 250, promise: 1 }),
    );
    const result = await validate([...explicit, "--json"]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.output).errors).toEqual([
      expect.stringContaining("mode"),
      expect.stringContaining("support"),
      expect.stringContaining("promise"),
    ]);
    expect((await validate(explicit)).output).not.toContain("internal error");
  });

  it("does not skip broken case lines or treat them as an internal failure", async () => {
    await writeFile(join(dir, "cases.jsonl"), `${cases}\n{}`);
    const result = await validate([...explicit, "--json"]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.output).errors[0]).toContain("line 3");
  });

  it("refuses the conventional holdout through either path before reading its contents", async () => {
    for (const arg of ["--gate", "--cases"]) {
      const argv = [...explicit];
      argv[argv.indexOf(arg) + 1] = join(dir, "holdout.jsonl");
      const result = await validate(argv);
      expect(result.exitCode).toBe(2);
      expect(result.output).toContain("holdout is sealed");
    }
    expect(vi.mocked(readFile).mock.calls.map(([path]) => basename(String(path)))).not.toContain(
      "holdout.jsonl",
    );
  });

  it("refuses a path resolving to the holdout before opening it", async () => {
    // Simulate a symlink without requiring Windows symlink privileges.
    vi.mocked(realpath)
      .mockResolvedValueOnce(join(dir, "gate.json"))
      .mockResolvedValueOnce(join(dir, "holdout.jsonl"));
    const result = await validate(["--dir", dir]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("holdout is sealed");
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it("turns bad usage and unreadable files into exit 2", async () => {
    for (const args of [
      [],
      ["--cases", "only"],
      ["--gate", "only"],
      ["--dir", dir, "--gate", "both"],
      ["--dir", dir, "--holdout", "file"],
      ["--dir", dir, "extra"],
      ["--dir", dir, "--live"],
      ["--dir", join(dir, "missing")],
      [...explicit, "--render", "-1"],
      [...explicit, "--render", "1.5"],
      [...explicit, "--render", "bad"],
    ]) {
      const result = await validate(args);
      expect(result.exitCode).toBe(2);
      expect(result.output).toContain("ratchet help validate");
      expect(result.output).not.toContain("internal error");
    }
    await writeFile(join(dir, "gate.json"), "{");
    expect((await validate(explicit)).exitCode).toBe(2);
    await rm(join(dir, "gate.json"));
    expect((await validate(explicit)).exitCode).toBe(2);
  });
});
