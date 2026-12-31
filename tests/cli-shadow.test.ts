import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { REFUND_HEADER } from "../examples/cases/make-refunds.ts";
import { requiredActs } from "../src/acceptance.ts";
import { CASE_SCHEMA, foldCases, parseCases } from "../src/cases/case.ts";
import { GATE_SCHEMA, PLACEHOLDER } from "../src/cases/files.ts";
import { compileGateFile } from "../src/cases/gatefile.ts";
import { gateFromLock, parseLock } from "../src/cases/lock.ts";
import { freeze } from "../src/cli/freeze.ts";
import { ingest } from "../src/cli/ingest.ts";
import { SHADOW_USAGE, shadow } from "../src/cli/shadow.ts";
import { Engine } from "../src/engine.ts";
import { JsonlLedger } from "../src/ledger/ledger.ts";
import { isHistory, isHoldout } from "../src/ledger/origin.ts";
import { judgeIf, RuleOracle } from "../src/oracles/rules.ts";
import type { Oracle } from "../src/types.ts";

let dir: string;
const path = (file: string) => join(dir, file);
const read = (file: string) => readFile(path(file), "utf8");
const write = (file: string, text: string) => writeFile(path(file), text);
const gate = {
  schema: GATE_SCHEMA,
  id: "desk",
  task: "t",
  question: { kind: "judge", id: "q", prompt: "Ready?" },
  state: { entries: [{ name: "item", from: "item", as: "field" }] },
  floors: [],
  reversible: true,
  policy: { actAbove: 0.8 },
  promise: 0.5,
  model: "vendor/model",
} as const;
const item = (id: string, split: "dev" | "holdout" = "dev") =>
  JSON.stringify({
    schema: CASE_SCHEMA,
    kind: "snapshot",
    task: "t",
    id,
    split,
    at: "2025-01-01",
    input: { item: id },
    selection: { kind: "random" },
  });
const oracle = new RuleOracle([judgeIf(/item/, 0.98)]);
const run = (...args: string[]) => shadow(["--dir", dir, ...args], { oracle });
const approve = async () =>
  expect(
    (
      await freeze(["--dir", dir, "--act-above", "0.8"], {
        print: () => {},
        ask: async () => "desk",
      })
    ).exitCode,
  ).toBe(0);
beforeEach(async () => {
  dir = await mkdtemp(join(process.cwd(), "ratchet-shadow-"));
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

it("does no work on help or bad arguments and reports usage errors as JSON on request", async () => {
  expect((await shadow(["-h"])).output).toBe(SHADOW_USAGE);
  for (const flags of [
    ["--budget", "0"],
    ["--limit", "0"],
    ["--limit", "2.5"],
    ["--typo"],
    ["extra"],
    ["--frozen"],
  ]) {
    const result = await run(...flags, "--json");
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.output).error).toContain("ratchet shadow");
  }
  expect(await readdir(dir)).toEqual([]);
});

it("previews the exact state, then resumes a limited live replay from the ledger and leaves the holdout unread", async () => {
  await write("gate.json", JSON.stringify(gate));
  await write("cases.jsonl", [item("z"), item("a")].join("\n"));
  await write("holdout.jsonl", "malformed SECRET");
  const decide = vi.spyOn(oracle, "decide");
  const preview = await run("--json");
  const text = compileGateFile(gate).project({ item: "a" }).text;
  expect(JSON.parse(preview.output)).toMatchObject({
    dryRun: true,
    frozen: false,
    preview: text,
    question: gate.question,
    sent: false,
    written: false,
    dailyBudgetUsd: 0.5,
    stages: { development: { asked: 2 } },
  });
  expect((await run()).output).toContain("Nothing was sent or written");
  expect(decide).not.toHaveBeenCalled();
  expect(await readdir(dir)).not.toContain("ledger.jsonl");
  const first = await run("--limit", "1", "--live", "--json");
  expect(JSON.parse(first.output)).toMatchObject({
    stoppedAtLimit: true,
    stages: { development: { asked: 1 } },
  });
  expect(decide.mock.calls[0]?.[0]).toBe(text);
  const next = await run("--json");
  expect(JSON.parse(next.output).stages.development).toMatchObject({ asked: 1, already: 1 });
  const last = await run("--live");
  expect(last.output).toContain("ratchet freeze");
  expect(last.output).not.toContain("SECRET");
  expect(decide).toHaveBeenCalledTimes(2);
  decide.mockRestore();
  expect((await new JsonlLedger(path("ledger.jsonl")).all()).map((r) => r.action)).toEqual([
    "review",
    "review",
  ]);
});

it("shows placeholder and projection errors on a dry run and refuses to spend while either remains", async () => {
  await write(
    "gate.json",
    JSON.stringify({ ...gate, question: { ...gate.question, prompt: `${PLACEHOLDER} fill in` } }),
  );
  await write("cases.jsonl", item("a").replace('"input":{"item"', '"input":{"missing"'));
  const preview = await run();
  expect(preview.exitCode).toBe(0);
  expect(preview.output).toMatch(/placeholder/);
  expect(preview.output).toMatch(/Projection failed/);
  expect((await run("--live")).exitCode).toBe(2);
  await write("cases.jsonl", item("a"));
  expect((await run("--live")).output).toContain("placeholder");
  expect(await readdir(dir)).not.toContain("ledger.jsonl");
});

it("refuses a holdout in development or overlapping paths without printing the case", async () => {
  await write("gate.json", JSON.stringify(gate));
  await write("cases.jsonl", item("private-example", "holdout"));
  for (const flags of [
    [],
    ["--live"],
    ["--cases", path("holdout.jsonl")],
    ["--ledger", path("gate.json")],
  ]) {
    const result = await run(...flags);
    expect(result.exitCode).toBe(2);
    expect(result.output).not.toContain("private-example");
  }
});

it("distinguishes a changed policy or plan from the lock and --frozen even ignores a broken candidate", async () => {
  await write("gate.json", JSON.stringify(gate));
  await write("cases.jsonl", item("development"));
  await write("holdout.jsonl", item("secret-case", "holdout"));
  await approve();
  const old = await read("gate.lock.json");
  for (const edit of [{ promise: 0.9 }, { policy: { actAbove: 0.91 } }, { notes: "candidate" }]) {
    await write("gate.json", JSON.stringify({ ...gate, ...edit }));
    const out = await run();
    expect(out.output).toMatch(/new candidate/);
    expect(out.output).not.toContain("secret-case");
    expect(JSON.parse((await run("--json")).output)).toMatchObject({
      frozen: false,
      candidate: true,
    });
  }
  await write("gate.json", "not JSON");
  const dry = await run("--frozen", "--json");
  expect(JSON.parse(dry.output)).toMatchObject({ frozen: true, stages: { holdout: { asked: 1 } } });
  expect(dry.output).not.toContain("secret-case");
  expect(await read("gate.lock.json")).toBe(old);
  const out = await run("--frozen", "--live");
  expect(out.output).not.toContain("secret-case");
  expect(out.output).toMatch(/Sealed holdout .*asked 1/);
  expect(out.output).toContain("Planned sample");
  expect(out.output).toContain("Left out 1");
  expect(out.output).toContain("no recorded model ID");
  expect((await run("--frozen", "--resume-pin")).exitCode).toBe(2);
  expect((await new JsonlLedger(path("ledger.jsonl")).all()).every(isHoldout)).toBe(true);
  await write("gate.lock.json", old.replace('"actAbove": 0.8', '"actAbove": 0.1'));
  expect((await run("--frozen")).exitCode).toBe(2);
});

it("uses all five file overrides with no directory", async () => {
  await write("draft", JSON.stringify(gate));
  await write("history", item("one"));
  await write("sealed", item("two", "holdout"));
  const flags = [
    "--cases",
    path("history"),
    "--gate",
    path("draft"),
    "--holdout",
    path("sealed"),
    "--lock",
    path("approval"),
    "--ledger",
    path("rows"),
  ];
  expect((await shadow([...flags, "--live"], { oracle })).exitCode).toBe(0);
  expect(
    (await freeze([...flags, "--act-above", "0.99"], { print: () => {}, ask: async () => "desk" }))
      .exitCode,
  ).toBe(0);
  expect((await shadow([...flags, "--live"], { oracle })).exitCode).toBe(0);
  expect(await new JsonlLedger(path("rows")).all()).toHaveLength(2);
  expect(parseLock(await read("approval")).gate.policy.actAbove).toBe(0.99);
});

async function developRefunds(rules: RuleOracle) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-17T10:00:00Z"));
  await copyFile("examples/cases/map.json", path("map.json"));
  await copyFile("examples/cases/gate.json", path("gate.json"));
  const args = ["--dir", dir];
  expect((await ingest(["examples/cases/refunds.csv", ...args])).exitCode).toBe(0);
  const pin = "typesafe/jev-1.13-20260917";
  const recorded: Oracle = {
    id: rules.id,
    decide: async (s, qs) => (await rules.decide(s, qs)).map((d) => ({ ...d, model: pin })),
  };
  const replay = async () => {
    const r = await shadow([...args, "--live", "--json"], { oracle: recorded });
    expect(r.exitCode, r.output).toBe(0);
    return JSON.parse(r.output);
  };
  const first = await replay();
  expect(first.stages.development.asked).toBe(472);
  expect(first.stages.development.floored).toBe(283);
  return { args, pin, recorded, replay };
}

it("refuses to freeze the original refund rules that give every policy approval the same confidence", async () => {
  const { args } = await developRefunds(
    new RuleOracle([
      judgeIf(/previous refunds .* exceeds limit/, 0.01),
      judgeIf(/Refund request/, 0.99),
    ]),
  );
  // The regenerated desk disagrees on 7 of 141 labelled approvals in 7 different
  // customers. Neither the Wilson scan nor the exact first edge clears 95%.
  const rows = await new JsonlLedger(path("ledger.jsonl")).all();
  const approvals = rows.filter((r) => r.go === 0.99 && r.outcome);
  expect(approvals).toHaveLength(141);
  expect(approvals.filter((r) => !r.outcome?.correct)).toHaveLength(7);
  const ask = vi.fn(async () => "refund.approve");
  const refused = await freeze(args, { print: () => {}, ask });
  expect(refused.exitCode).toBe(2);
  expect(refused.output).toContain("151 eligible labels");
  expect(refused.output).toContain("neither the exact nor the Wilson lower bound");
  expect(ask).not.toHaveBeenCalled();
  expect(await readdir(dir)).not.toContain("gate.lock.json");
}, 30000);

it("walks the example from two exports to an accepted application gate with no enforcement during replay", async () => {
  // Floors settle requests outside the window or over the amount limit. Inside,
  // the desk makes exceptions near each limit, so give those approvals only 0.75.
  const { args, pin, recorded, replay } = await developRefunds(
    new RuleOracle([
      judgeIf(/previous refunds .* exceeds limit/, 0.01),
      judgeIf(/previous refunds equals limit/, 0.75),
      judgeIf(/age at request equals|refund window .* by [12] days/, 0.75),
      judgeIf(/request equals refund limit|refund limit .* by [1-4]?\d(?:\.\d+)? USD/, 0.75),
      judgeIf(/Refund request/, 0.99),
    ]),
  );
  const screen: string[] = [];
  const approval = await freeze([...args, "--approved-by", "Jordan"], {
    print: (s) => screen.push(s),
    ask: async () => "refund.approve",
  });
  expect(approval.exitCode, approval.output).toBe(0);
  // All 117 clear approvals from 92 customers agree. The passing edges tie at
  // (92.5 / 93)^59, short of 80%, so freeze proposes the lowest of them.
  expect(screen.join("")).toMatch(
    /0\.80 \(proposed\)\s*\| 117\/151 \(77\.5%\)\s*\| 0\/92\s*\| 96\.8%\s*\| 72\.8%/,
  );
  expect(screen.join("")).toContain("falls short of 80%");
  expect(screen.join("")).toContain("Wilson scan  0.99  acts on 117/151 rows (77.5%)");
  const lock = parseLock(await read("gate.lock.json"));
  expect(lock).toMatchObject({
    pin,
    gate: { policy: { actAbove: 0.8 } },
    approval: { holdout: 128, bar: { method: "exact", rows: 151 } },
  });
  expect(lock.gate).toEqual(JSON.parse(await read("gate.json")));
  const held = await replay();
  expect(held).toMatchObject({
    frozen: true,
    skippedHistory: 472,
    stages: { holdout: { asked: 128 } },
    rollout: { mode: "shadow", acceptance: { acts: 0, status: "collecting" } },
  });
  const rows = () => new JsonlLedger(path("ledger.jsonl")).all();
  expect((await rows()).every(isHistory)).toBe(true);
  const n = requiredActs(lock.gate.promise);
  const fresh = Array.from({ length: n }, (_, i) =>
    [
      `new-${i}`,
      `customer-${i}`,
      "2026-12-18",
      "2026-12-15",
      100 + i,
      "USD",
      "team",
      0,
      `Wrong plan ${i}`,
      "approved",
      "agent:amira",
      "2026-12-19",
      false,
    ].join(","),
  );
  await write("later.csv", [REFUND_HEADER.join(","), ...fresh].join("\n"));
  expect((await ingest([path("later.csv"), ...args])).exitCode).toBe(0);
  const result = await replay();
  expect(result).toMatchObject({
    stages: { holdout: { already: 128, asked: 0 }, prospective: { asked: n } },
    rollout: { mode: "enforce", acceptance: { status: "accepted" }, grade: { kind: "measured" } },
  });
  expect((await replay()).stages.prospective).toMatchObject({ asked: 0, already: n });
  const all = await rows();
  expect(all).toHaveLength(600 + n);
  expect(all.every((r) => r.mode === "shadow" && r.action === "review")).toBe(true);
  const final = parseLock(await read("gate.lock.json"));
  expect(final.checkpoint).toMatchObject({
    mode: "enforce",
    accepted: { sample: all.slice(-n).map((r) => r.id) },
  });
  const { gate: app, project } = gateFromLock(
    new Engine({ oracle: recorded, ledger: new JsonlLedger(path("ledger.jsonl")) }),
    final,
  );
  expect((await app.rollout.evaluate()).mode).toBe("enforce");
  const input = foldCases(parseCases(await read("cases.jsonl"))).at(-1)?.snapshot.input;
  if (!input) throw new Error("no case");
  expect((await app.ask(project(input))).action).toBe("act");
}, 30000);
