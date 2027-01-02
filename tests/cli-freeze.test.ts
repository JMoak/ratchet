import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CASE_SCHEMA } from "../src/cases/case.ts";
import { GATE_SCHEMA, PLACEHOLDER } from "../src/cases/files.ts";
import { hashGateFile } from "../src/cases/gatefile.ts";
import { parseLock } from "../src/cases/lock.ts";
import { FREEZE_USAGE, freeze } from "../src/cli/freeze.ts";
import { shadow } from "../src/cli/shadow.ts";
import { JsonlLedger } from "../src/ledger/ledger.ts";
import { judgeIf, RuleOracle } from "../src/oracles/rules.ts";
import type { Oracle } from "../src/types.ts";

let dir: string;
const path = (file: string) => join(dir, file);
const read = (file: string) => readFile(path(file), "utf8");
const write = (file: string, text: string) => writeFile(path(file), text);
const file = {
  schema: GATE_SCHEMA,
  id: "desk",
  task: "t",
  question: {
    kind: "judge",
    id: "q",
    prompt: "Is the request eligible?",
    criteria: { yes: "Eligible under the terms." },
  },
  state: {
    entries: [
      { name: "item", from: "item", as: "field" },
      { name: "reason", from: "text", as: "untrusted" },
    ],
  },
  floors: [
    {
      id: "manual-review",
      on: "item",
      action: "review",
      why: "Check exceptions.",
      when: { op: "eq", value: "exception" },
    },
  ],
  reversible: true,
  policy: { actAbove: 0.8 },
  promise: 0.5,
  model: "vendor/model",
} as const;
const head = { schema: CASE_SCHEMA, task: "t" };
function lines(
  id: string,
  input: {
    truth?: boolean;
    holdout?: boolean;
    at?: string;
    selection?: string;
    route?: string;
    group?: string;
    item?: string;
  } = {},
) {
  const {
    truth = true,
    holdout = false,
    at = "2025-01-01",
    selection = "random",
    route = "direct",
    group,
    item,
  } = input;
  return [
    JSON.stringify({
      ...head,
      kind: "snapshot",
      id,
      at,
      group,
      input: { item: item ?? id, text: "from the customer" },
      selection: { kind: selection, population: "Desk tickets" },
      ...(holdout ? { split: "holdout" } : {}),
    }),
    JSON.stringify({
      ...head,
      kind: "answer",
      id,
      at,
      truth,
      source: "desk:person",
      route,
      exposed: false,
    }),
  ].join("\n");
}
const batch = (n: number, params: Parameters<typeof lines>[1] = {}) =>
  Array.from({ length: n }, (_, i) => lines(`id-${i}`, params)).join("\n");
const rules = new RuleOracle([judgeIf(/item/, 0.99)]);
function recorded(model: string): Oracle {
  return {
    id: rules.id,
    decide: async (s, qs) => (await rules.decide(s, qs)).map((d) => ({ ...d, model })),
  };
}
const pin = "vendor/model-20261217";
const live = (oracle = recorded(pin), ...args: string[]) =>
  shadow(["--dir", dir, "--live", "--json", ...args], { oracle });
function terminal(answer: string | undefined = "desk") {
  const messages: string[] = [];
  const ask = vi.fn(async (prompt: string) => {
    messages.push(prompt);
    return answer;
  });
  return { ask, print: (s: string) => messages.push(s), transcript: () => messages.join("") };
}
const barRows = (screen: string) =>
  screen
    .split("\n")
    .filter((line) => line.startsWith("| 0."))
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
const manual = ["--act-above", "0.91"];
beforeEach(async () => {
  dir = await mkdtemp(join(process.cwd(), "ratchet-freeze-"));
  await write("gate.json", JSON.stringify(file));
  await write("cases.jsonl", lines("exception"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it("requires a terminal and the exact gate id, never a flag or an EOF", async () => {
  const argv = ["--dir", dir, ...manual];
  expect((await freeze(["--help"])).output).toBe(FREEZE_USAGE);
  expect((await freeze(argv)).output).toMatch(/interactive terminal/);
  for (const flags of [["--yes"], ["--act-above", "1.1"], ["--approved-by", " "], ["junk"]]) {
    const io = terminal();
    expect((await freeze(["--dir", dir, ...flags], io)).exitCode).toBe(2);
    expect(io.ask).not.toHaveBeenCalled();
  }
  for (const answer of ["yes", "DESK", "desk ", undefined]) {
    const result = await freeze(argv, { print: () => {}, ask: async () => answer });
    expect(result.exitCode).toBe(1);
    expect(await read("gate.json")).toBe(JSON.stringify(file));
    expect(await readdir(dir)).not.toContain("gate.lock.json");
  }
});

it("shows the rubric, entries, floor support, sample, provenance and sealed count before approval", async () => {
  await write(
    "cases.jsonl",
    [
      lines("exception", { truth: false }),
      lines("ok", { selection: "unknown", route: "inferred" }),
    ].join("\n"),
  );
  await write("holdout.jsonl", lines("SECRET", { holdout: true }));
  const io = terminal();
  const result = await freeze(["--dir", dir, ...manual, "--approved-by", "A. Reviewer"], io);
  expect(result.exitCode, result.output).toBe(0);
  for (const s of [
    file.question.prompt,
    file.question.criteria.yes,
    "field",
    "untrusted",
    "manual-review",
    "Check exceptions.",
    "Fired on 1 of 2",
    "false",
    "random",
    "unknown",
    "Desk tickets",
    "census 1",
    "consequence 1",
    "cases are being treated as independent",
    "0.91",
    "set by hand",
    "50.0%",
    "5 acts",
    "95.0%",
    "0 errors",
    "1 per group",
    "Sealed holdout  1",
    "vendor/model",
    "unpinned",
    "A. Reviewer",
  ])
    expect(io.transcript()).toContain(s);
  expect(io.transcript()).not.toContain("SECRET");
  expect(io.transcript().endsWith(io.ask.mock.calls[0]?.[0] ?? "missing")).toBe(true);
  expect(io.ask).toHaveBeenCalledTimes(1);
  const lock = parseLock(await read("gate.lock.json"));
  expect(lock).toMatchObject({
    schema: "ratchet.lock/2",
    skewedHistory: [],
    checkpoint: { afterId: null, emptyAnchor: expect.any(String) },
    approval: {
      approvedBy: "A. Reviewer",
      groupsDeclared: false,
      bar: { method: "manual", rows: 0 },
      holdout: 1,
    },
  });
  expect(lock.pin).toBeUndefined();
  expect(lock.gate).toEqual(JSON.parse(await read("gate.json")));
  expect(lock.evidenceVersion).toBe(hashGateFile(lock.gate));
  expect(await readdir(dir)).not.toContain("ledger.jsonl");
});

it("preserves the first prospective row across restarts after a manual freeze on an empty ledger", async () => {
  expect((await freeze(["--dir", dir, ...manual], terminal())).exitCode).toBe(0);
  const lock = parseLock(await read("gate.lock.json"));
  await write("cases.jsonl", [lines("exception"), batch(5, { at: lock.frozenAt })].join("\n"));
  const partial = await live(recorded(pin), "--limit", "1");
  expect(JSON.parse(partial.output).rollout.acceptance).toMatchObject({ acts: 1 });
  const first = (await new JsonlLedger(path("ledger.jsonl")).all())[0];
  expect(first?.detail?.rolloutStarts).toHaveLength(1);
  const complete = await live();
  expect(JSON.parse(complete.output).rollout).toMatchObject({
    mode: "enforce",
    acceptance: { status: "accepted" },
  });
  const promoted = parseLock(await read("gate.lock.json"));
  expect(promoted.checkpoint).toMatchObject({
    mode: "enforce",
    accepted: { sample: expect.arrayContaining([first?.id]) },
  });
});

it("refuses placeholders and invalid projected cases before confirmation, including with a manual bar", async () => {
  const io = terminal();
  await write(
    "gate.json",
    JSON.stringify({
      ...file,
      question: { ...file.question, prompt: `${PLACEHOLDER} write this` },
    }),
  );
  const first = await freeze(["--dir", dir, ...manual], io);
  expect(first.exitCode).toBe(2);
  expect(first.output).toContain("placeholder");
  await write("gate.json", JSON.stringify(file));
  await write("cases.jsonl", lines("one").replace('"truth":true', '"truth":"yes"'));
  const invalid = await freeze(["--dir", dir, ...manual], io);
  expect(invalid.exitCode).toBe(2);
  expect(invalid.output).toMatch(/invalid answers/);
  expect(io.ask).not.toHaveBeenCalled();
});

it("distinguishes too little support from enough rows but no bar", async () => {
  const io = terminal();
  expect((await freeze(["--dir", dir], io)).output).toMatch(/Too few rows/);
  await write("cases.jsonl", batch(35, { truth: false }));
  expect((await live()).exitCode).toBe(0);
  const result = await freeze(["--dir", dir], io);
  expect(result.exitCode).toBe(2);
  expect(result.output).toMatch(/No bar reaches.*35 development rows/);
  expect(io.ask).not.toHaveBeenCalled();
});

it("fits only the selected label classes on unselected development cases and pins the recorded model", async () => {
  // The plan needs 30 clean units at 90% confidence, 39 at the default 95%. Even 30
  // clean rows cannot clear the Wilson scan, so only the exact fit can propose a bar.
  const candidate = {
    ...file,
    promise: 0.925,
    plan: { confidence: 0.9 },
    labels: { sources: ["blind"] },
  };
  await write("gate.json", JSON.stringify(candidate));
  await write(
    "cases.jsonl",
    [
      batch(30),
      lines("target", { route: "review", selection: "targeted" }),
      lines("unknown", { route: "review", selection: "unknown" }),
      ...Array.from({ length: 28 }, (_, i) => lines(`blind-${i}`, { route: "review" })),
    ].join("\n"),
  );
  expect((await live()).exitCode).toBe(0);
  const refused = await freeze(["--dir", dir], terminal());
  expect(refused.exitCode).toBe(2);
  expect(refused.output).toMatch(/28 eligible/);
  await write(
    "cases.jsonl",
    [
      await read("cases.jsonl"),
      lines("new1", { route: "review", group: "team" }),
      lines("new2", { route: "review" }),
    ].join("\n"),
  );
  expect((await live()).exitCode).toBe(0);
  const io = terminal();
  const result = await freeze(["--dir", dir], io);
  expect(result.exitCode, result.output).toBe(0);
  expect(io.transcript()).toContain("fitted on 30");
  expect(io.transcript()).toContain("Groups declared");
  expect(io.transcript()).toContain("exact one-sided 90.0% lower bound on groups");
  expect(barRows(io.transcript())[0]).toEqual([
    "0.05 (proposed)",
    "30/30 (100.0%)",
    "0/30",
    "92.6%",
    "61.4%",
  ]);
  expect(io.transcript()).toContain("falls short of 80%");
  expect(io.transcript()).not.toContain("Wilson scan");
  const lock = parseLock(await read("gate.lock.json"));
  const rows = await new JsonlLedger(path("ledger.jsonl")).all();
  expect(lock).toMatchObject({
    pin,
    gate: { model: file.model, policy: { actAbove: 0.05 } },
    checkpoint: { afterId: rows.at(-1)?.id },
    approval: {
      groupsDeclared: true,
      selections: [
        { kind: "random", cases: 60, fitRows: 30 },
        { kind: "targeted", cases: 1, fitRows: 0 },
        { kind: "unknown", cases: 1, fitRows: 0 },
      ],
      bar: { method: "exact", rows: 30, sources: { blind: 30, census: 0 } },
    },
  });
});

it("shows only the bars meeting the promise by group and compares row coverage with the Wilson scan", async () => {
  await write("gate.json", JSON.stringify({ ...file, promise: 0.9 }));
  // Sixty clean rows are just 30 groups. A wrong act at 0.75 fails the exact test
  // on 31 groups but clears both bounds if those repeated rows count separately.
  await write(
    "cases.jsonl",
    [
      ...Array.from({ length: 60 }, (_, i) => lines(`ok-${i}`, { group: `team-${i % 30}` })),
      lines("borderline", { truth: false, group: "other" }),
      lines("unknown", { selection: "unknown" }),
      lines("exception"),
    ].join("\n"),
  );
  const oracle = new RuleOracle([judgeIf(/borderline/, 0.75), judgeIf(/item/, 0.99)]);
  expect((await live(oracle)).exitCode).toBe(0);
  const io = terminal();
  const result = await freeze(["--dir", dir], io);
  expect(result.exitCode, result.output).toBe(0);
  const bars = barRows(io.transcript());
  expect(bars.map(([bar]) => bar)).toEqual(["0.80 (proposed)", "0.85", "0.90", "0.95"]);
  expect(bars[0]?.slice(1)).toEqual(["60/61 (98.4%)", "0/30", "90.5%", "62.4%"]);
  expect(io.transcript()).toContain("keeps the most coverage (98.4%)");
  expect(io.transcript()).toContain("falls short of 80%");
  expect(io.transcript()).toContain("Wilson scan  0.75  acts on 61/61 rows (100.0%).");
  expect(io.transcript()).not.toContain("No exact bar");
  expect(parseLock(await read("gate.lock.json"))).toMatchObject({
    gate: { policy: { actAbove: 0.8 } },
    approval: { bar: { method: "exact", rows: 61, sources: { blind: 0, census: 61 } } },
  });
});

it("freezes the lowest edge likely to pass and shows what the extra margin costs", async () => {
  await write(
    "gate.json",
    JSON.stringify({ ...file, policy: { actAbove: 0.95, refuseBelow: 0.8 } }),
  );
  await write(
    "cases.jsonl",
    [batch(35), lines("near", { truth: false }), lines("far", { truth: false })].join("\n"),
  );
  const oracle = new RuleOracle([
    judgeIf(/near/, 0.85),
    judgeIf(/far/, 0.9),
    judgeIf(/item/, 0.99),
  ]);
  expect((await live(oracle)).exitCode).toBe(0);
  const io = terminal();
  const result = await freeze(["--dir", dir], io);
  expect(result.exitCode, result.output).toBe(0);
  const screen = io.transcript();
  expect(screen).toMatch(/Bar .*Acts \(rows\).*Wrong groups.*Lower bound.*Est\. pass/);
  expect(barRows(screen)).toEqual([
    ["0.85", "37/37 (100.0%)", "2/37", "83.9%", "71.2%"],
    ["0.90 (proposed)", "36/37 (97.3%)", "1/36", "87.5%", "81.3%"],
    ["0.95", "35/37 (94.6%)", "0/35", "91.8%", "93.2%"],
  ]);
  expect(screen).toContain("from 0.85 to 0.90 reduces coverage from 100.0% to 97.3% (1 fewer row)");
  expect(screen).toContain("chance of passing the planned test from 71.2% to 81.3%");
  expect(screen).toContain("lowest bar with at least an 80% estimated chance");
  expect(screen).toContain("may be optimistic");
  expect(screen).toContain("Wilson scan  0.85  acts on 37/37 rows (100.0%).");
  expect(parseLock(await read("gate.lock.json"))).toMatchObject({
    gate: { policy: { actAbove: 0.9, refuseBelow: 0.8 } },
    approval: { bar: { method: "exact", rows: 37 } },
  });
});

it.each([
  [0, "no wrong acts in 59", "4.8%"],
  [1, "up to 1 wrong act in 93", "5.0%"],
] as const)(
  "explains a scan-only proposal under a plan allowing %i errors",
  async (maxErrors, allowance, chance) => {
    await write("gate.json", JSON.stringify({ ...file, promise: 0.95, plan: { maxErrors } }));
    await write("cases.jsonl", batch(80, { group: "one-customer" }));
    expect((await live()).exitCode).toBe(0);
    const io = terminal();
    const result = await freeze(["--dir", dir], io);
    expect(result.exitCode, result.output).toBe(0);
    expect(barRows(io.transcript())).toEqual([]);
    expect(io.transcript()).toContain("Wilson scan (proposed)  0.99  acts on 80/80 rows (100.0%).");
    expect(io.transcript()).toContain("No exact bar");
    expect(io.transcript()).toContain("meets the promise on average");
    expect(io.transcript()).toContain(`planned test allows ${allowance}`);
    expect(io.transcript()).toContain(`At exactly 95.0% accuracy, a gate passes ${chance}`);
    expect(io.transcript()).toMatch(/stricter bar.*--act-above.*more development rows/);
    expect(parseLock(await read("gate.lock.json"))).toMatchObject({
      gate: { policy: { actAbove: 0.99 } },
      approval: { bar: { method: "fitted", rows: 80, sources: { blind: 0, census: 80 } } },
    });
  },
);

it("can use a small exact sample but never proposes an edge within the refusal band", async () => {
  await write(
    "gate.json",
    JSON.stringify({ ...file, policy: { ...file.policy, refuseBelow: 0.1 } }),
  );
  await write("cases.jsonl", batch(5));
  expect((await live()).exitCode).toBe(0);
  const result = await freeze(["--dir", dir], terminal());
  expect(result.exitCode, result.output).toBe(0);
  expect(parseLock(await read("gate.lock.json"))).toMatchObject({
    gate: { policy: { actAbove: 0.15, refuseBelow: 0.1 } },
    approval: { bar: { method: "exact", rows: 5 } },
  });
});

it("keeps a manual override independent of both available fits", async () => {
  await write("cases.jsonl", batch(30));
  expect((await live()).exitCode).toBe(0);
  const io = terminal();
  expect((await freeze(["--dir", dir, ...manual], io)).exitCode).toBe(0);
  expect(io.transcript()).toContain("0.91, set by hand");
  expect(barRows(io.transcript())).toEqual([]);
  expect(io.transcript()).not.toContain("Wilson scan");
  expect(parseLock(await read("gate.lock.json"))).toMatchObject({
    gate: { policy: { actAbove: 0.91 } },
    approval: { bar: { method: "manual", rows: 0, sources: { blind: 0, census: 0 } } },
  });
});

it("refuses duplicate case decisions even when an exact bar would pass", async () => {
  await write("cases.jsonl", batch(5));
  expect((await live()).exitCode).toBe(0);
  const ledger = new JsonlLedger(path("ledger.jsonl"));
  const [first] = await ledger.all();
  if (!first) throw new Error("missing development row");
  await ledger.append({ ...first, id: "duplicate" });
  const io = terminal();
  const result = await freeze(["--dir", dir], io);
  expect(result.exitCode).toBe(2);
  expect(result.output).toContain("multiple decisions");
  expect(io.ask).not.toHaveBeenCalled();
});

it("refuses mixed model ids even for an override, without mixing in other configurations or floors", async () => {
  await write("cases.jsonl", [batch(2), lines("exception")].join("\n"));
  // The exception sorts first and is settled without a model call.
  await live(recorded("one"), "--limit", "2");
  await live(recorded("two"));
  const io = terminal();
  const refuse = await freeze(["--dir", dir, ...manual], io);
  expect(refuse.exitCode).toBe(2);
  expect(refuse.output).toMatch(/more than one model/);
  expect(io.ask).not.toHaveBeenCalled();
  await write("gate.json", JSON.stringify({ ...file, model: "new/alias" }));
  await live(recorded("three"));
  expect((await freeze(["--dir", dir, ...manual], io)).exitCode).toBe(0);
  expect(parseLock(await read("gate.lock.json")).pin).toBe("three");
});

it("asks for a new approval if more cases arrive during the review", async () => {
  const result = await freeze(["--dir", dir, ...manual], {
    print: () => {},
    ask: async () => {
      await write("cases.jsonl", [lines("exception"), lines("late")].join("\n"));
      return file.id;
    },
  });
  expect(result.exitCode).toBe(2);
  expect(result.output).toMatch(/cases.*changed during approval/i);
  expect(await read("gate.json")).toBe(JSON.stringify(file));
  expect(await readdir(dir)).not.toContain("gate.lock.json");
});

it("does not overwrite a candidate changed while the person was reading", async () => {
  const changed = JSON.stringify({ ...file, notes: "edited" });
  const r = await freeze(["--dir", dir, ...manual], {
    print: () => {},
    ask: async () => {
      await write("gate.json", changed);
      return "desk";
    },
  });
  expect(r.exitCode).toBe(2);
  expect(await read("gate.json")).toBe(changed);
  expect(await readdir(dir)).not.toContain("gate.lock.json");
});

it("restores the original candidate if the lock cannot be written", async () => {
  const result = await freeze(
    ["--dir", dir, ...manual, "--lock", path("missing/approval.json")],
    terminal(),
  );
  expect(result.exitCode).toBe(2);
  expect(await read("gate.json")).toBe(JSON.stringify(file));
  expect((await readdir(dir)).sort()).toEqual(["cases.jsonl", "gate.json"]);
});
