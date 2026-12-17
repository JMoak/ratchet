import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CASE_SCHEMA } from "../src/cases/case.ts";
import { GATE_SCHEMA } from "../src/cases/files.ts";
import { freeze } from "../src/cli/freeze.ts";
import { REFEREE_USAGE, referee } from "../src/cli/referee.ts";
import { shadow } from "../src/cli/shadow.ts";
import { JsonlLedger } from "../src/ledger/ledger.ts";
import { judgeIf, RuleOracle } from "../src/oracles/rules.ts";
import type { Oracle } from "../src/types.ts";

let dir: string;
const path = (name: string) => join(dir, name);
const read = (name = "ledger.jsonl") => readFile(path(name), "utf8");
const gate = {
  schema: GATE_SCHEMA,
  id: "desk",
  task: "refund",
  model: "typesafe/jev-1.13",
  question: { kind: "judge", id: "eligible", prompt: "Eligible?" },
  state: { entries: [{ name: "item", as: "field", from: "item" }] },
  reversible: true,
  floors: [],
  policy: { actAbove: 0.8 },
  promise: 0.5,
};
const model = "vendor/other-1";
const item = (id: string, split: "dev" | "holdout" = "dev", at = "2025-01-01") =>
  JSON.stringify({
    schema: CASE_SCHEMA,
    task: gate.task,
    kind: "snapshot",
    id,
    split,
    at,
    selection: { kind: "census" },
    input: { item: id },
    group: id,
  });

function pinned(pin: string, cost = 0): Oracle {
  const rules = new RuleOracle([judgeIf(/one/, 0.9), judgeIf(/item/, pin === model ? 0.1 : 0.98)]);
  return {
    id: pin,
    decide: async (s, qs) => (await rules.decide(s, qs)).map((d) => ({ ...d, cost, model: pin })),
  };
}
const replay = async (oracle = pinned(gate.model)) => {
  const result = await shadow(["--dir", dir, "--live"], { oracle });
  expect(result.exitCode, result.output).toBe(0);
};
const run = (oracle: Oracle, ...flags: string[]) =>
  referee(["--dir", dir, "--model", model, ...flags], { oracle });
beforeEach(async () => {
  dir = await mkdtemp(join(process.cwd(), "ratchet-referee-"));
  await writeFile(path("gate.json"), JSON.stringify(gate));
  await writeFile(path("cases.jsonl"), [item("one"), item("two")].join("\n"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it("previews and resumes without sending a dry request or rewriting any past decision", async () => {
  await replay();
  const oracle = pinned(model);
  const calls = vi.spyOn(oracle, "decide");
  const before = await read();
  const preview = await run(oracle, "--json", "--limit", "1");
  expect(preview.exitCode, preview.output).toBe(0);
  expect(JSON.parse(preview.output)).toMatchObject({
    dryRun: true,
    sent: false,
    written: false,
    dailyBudgetUsd: 0.5,
    asked: 1,
    pairs: 0,
    stoppedAtLimit: true,
    stages: { development: { asked: 1 }, prospective: { asked: 0 }, holdout: { asked: 0 } },
  });
  expect((await run(oracle)).output).toContain("Nothing was sent or written.");
  expect(calls).not.toHaveBeenCalled();
  expect(await read()).toBe(before);
  const first = await referee(
    [
      "--gate",
      path("gate.json"),
      "--ledger",
      path("ledger.jsonl"),
      "--model",
      model,
      "--live",
      "--limit=1",
      "--json",
    ],
    { oracle },
  );
  expect(JSON.parse(first.output)).toMatchObject({
    asked: 1,
    pairs: 1,
    differ: 0,
    stoppedAtLimit: true,
  });
  const next = await run(oracle, "--live");
  expect(next.output).toContain("disagree on 50.0% of 2 pairs");
  expect(next.output).toContain("at least one of the two judges is wrong on at least 50.0%");
  expect(next.output).toContain("this is not this gate's error rate");
  expect(next.output).toContain("both judges are wrong together");
  expect(next.output).toContain("Referee disagreed");
  const after = await read();
  expect(after.startsWith(before)).toBe(true);
  expect(after).not.toContain('"type":"outcome"');
  const again = JSON.parse((await run(oracle, "--live", "--json")).output);
  expect(again).toMatchObject({
    dryRun: false,
    asked: 0,
    pairs: 2,
    differ: 1,
    disagreements: [
      {
        kind: "borrowed",
        via: { type: "disagreement", rate: 0.5, pairs: 2, models: [gate.model, model] },
      },
    ],
  });
  expect(next.output).toContain(again.sentences[0]);
  expect(await read()).toBe(after);
  expect(calls).toHaveBeenCalledTimes(2);
});

it("can only see the sealed cases once a frozen shadow replay recorded them", async () => {
  const oracle = pinned(model);
  const calls = vi.spyOn(oracle, "decide");
  await writeFile(path("holdout.jsonl"), item("SECRET", "holdout"));
  await replay();
  for (const flag of ["--gate", "--ledger"]) {
    const result = await run(oracle, "--live", flag, path("holdout.jsonl"));
    expect(result.exitCode).toBe(2);
    expect(result.output).not.toContain("SECRET");
  }
  const before = await run(oracle, "--live", "--json");
  expect(JSON.parse(before.output).stages.holdout.asked).toBe(0);
  expect(calls.mock.calls.map(([s]) => s).join("")).not.toContain("SECRET");
  const frozen = await freeze(["--dir", dir, "--act-above", "0.8"], {
    print() {},
    ask: async () => "desk",
  });
  expect(frozen.exitCode, frozen.output).toBe(0);
  await writeFile(
    path("cases.jsonl"),
    `${await read("cases.jsonl")}\n${item("later", "dev", "2099-01-01")}`,
  );
  await replay();
  const lock = await read("gate.lock.json");
  const next = await run(oracle, "--live", "--json");
  expect(JSON.parse(next.output)).toMatchObject({
    asked: 2,
    stages: { development: { already: 2 }, holdout: { asked: 1 }, prospective: { asked: 1 } },
  });
  expect(next.output).not.toContain("SECRET");
  const rows = await new JsonlLedger(path("ledger.jsonl")).all();
  const seconds = rows.filter((r) => r.gateId === "desk.referee");
  expect(seconds[2]?.tags).toEqual(
    expect.arrayContaining(["origin:history", "split:holdout", "group:SECRET"]),
  );
  expect(seconds[3]?.tags).not.toContain("origin:history");
  expect(await read("gate.lock.json")).toBe(lock);
});

it("charges the daily budget shared by both gates across fresh invocations", async () => {
  await replay(pinned(gate.model, 0.05));
  const oracle = pinned(model, 0.05);
  const calls = vi.spyOn(oracle, "decide");
  for (const asked of [1, 0]) {
    const result = await run(oracle, "--live", "--budget", "0.15", "--json");
    expect(JSON.parse(result.output)).toMatchObject({ asked, stoppedAtBudget: true, pairs: 1 });
  }
  expect(calls).toHaveBeenCalledTimes(1);
  const again = await run(oracle, "--live", "--budget", "0.2", "--json");
  expect(JSON.parse(again.output)).toMatchObject({ asked: 1, pairs: 2, cost: 0.05 });
});

it("reports usage errors, including two pins of one family, without buying anything", async () => {
  await replay();
  const before = await read();
  expect((await referee(["--help"])).output).toBe(REFEREE_USAGE);
  const oracle = pinned(model);
  const calls = vi.spyOn(oracle, "decide");
  const same = await referee(["--dir", dir, "--live", "--model", "jev-1.14-fp8"], { oracle });
  expect(same.exitCode).toBe(2);
  expect(same.output).toContain("both jev");
  for (const flags of [
    ["--limit", "0"],
    ["--limit", "1.5"],
    ["--budget", "0"],
    ["--bogus"],
    ["extra"],
  ]) {
    const result = await run(oracle, "--live", "--json", ...flags);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.output).error).toContain("ratchet referee");
  }
  expect((await referee(["--dir", dir])).exitCode).toBe(2);
  expect(calls).not.toHaveBeenCalled();
  expect(await read()).toBe(before);
});
