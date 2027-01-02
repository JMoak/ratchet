import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  GATE_SCHEMA,
  type GateFile,
  MAP_SCHEMA,
  type MapFile,
  PLACEHOLDER,
} from "../src/cases/files.ts";
import { parseLock, serializeLock } from "../src/cases/lock.ts";
import type { CommandResult } from "../src/cli/common.ts";
import { freeze } from "../src/cli/freeze.ts";
import { ingest } from "../src/cli/ingest.ts";
import { init } from "../src/cli/init.ts";
import * as provider from "../src/cli/oracle.ts";
import { review } from "../src/cli/review.ts";
import { shadow } from "../src/cli/shadow.ts";
import { STATUS_USAGE, type StatusReport, status } from "../src/cli/status.ts";
import * as oracles from "../src/oracles/oracle.ts";
import { judgeIf, RuleOracle } from "../src/oracles/rules.ts";
import type { Oracle } from "../src/types.ts";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

let dir: string;
const path = (file: string) => join(dir, file);
const read = (name: string) => readFile(path(name), "utf8");
const write = (name: string, data: unknown) =>
  writeFile(path(name), typeof data === "string" ? data : JSON.stringify(data));
const args = () => ["--dir", dir];
const at = () => `--dir "${dir}"`;

const instant = "2030-01-01T00:00:00.000Z";
const map = {
  schema: MAP_SCHEMA,
  task: "desk",
  id: "id",
  at: "at",
  group: "group",
  selection: { kind: "census" },
  input: { item: { from: "item", type: "string" } },
  answer: {
    from: "decision",
    values: { yes: true, no: false },
    skip: ["pending"],
    exposed: false,
    route: "direct",
    source: "desk:staff",
  },
} satisfies MapFile;
const gate = {
  schema: GATE_SCHEMA,
  id: "desk",
  task: "desk",
  question: { kind: "judge", id: "approve", prompt: "Approve this item?" },
  state: { entries: [{ name: "item", from: "item", as: "field" }] },
  floors: [],
  reversible: true,
  policy: { actAbove: 0.8 },
  // Five independent acts are needed for a 50% promise at 95% confidence.
  promise: 0.5,
  plan: { maxPerGroup: 1, adjudication: "confirm-wrong" },
  model: "test/desk",
} satisfies GateFile;
const rules = new RuleOracle([judgeIf(/item/, 0.99)]);
const oracle: Oracle = {
  id: rules.id,
  decide: async (s, qs) => (await rules.decide(s, qs)).map((d) => ({ ...d, model: "test/desk-1" })),
};
const none = { development: 0, holdout: 0, prospective: 0 };
const collecting = { status: "collecting", acts: 0, needed: 5 };

beforeEach(async () => {
  dir = await mkdtemp(join(process.cwd(), "ratchet status-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(instant));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

async function ok(result: Promise<CommandResult>) {
  const { exitCode, output } = await result;
  expect(exitCode, output).toBe(0);
  return output;
}

async function report(): Promise<StatusReport> {
  return JSON.parse(await ok(status([...args(), "--json"])));
}

const person = (why: RegExp, command?: string) => ({
  actor: "person",
  ...(command ? { command: `ratchet ${command}` } : {}),
  why: expect.stringMatching(why),
});
const anyone = (command: string, why = /\S/) => ({
  actor: "anyone",
  command: `ratchet ${command}`,
  why: expect.stringMatching(why),
});
const live = () => person(/provider/, `shadow ${at()} --live`);
const later = () => anyone(`ingest <later export> ${at()}`, /after the freeze/);
const blind = (why: RegExp) => person(why, `review ${at()} --planned`);
const save = () =>
  anyone(`shadow ${at()} --live`, /ledger.*lock does not record.*asks nothing new/);
const enforce = () => person(/Enforcing is your decision.*gateFromLock.*audits/);

async function setup() {
  await write("gate.json", gate);
  await write("map.json", map);
}

async function load(rows: string[]) {
  await write("input.csv", ["id,group,at,item,decision", ...rows].join("\n"));
  await ok(ingest([path("input.csv"), ...args()]));
}

// Distinct states, and the first five held groups are fixed before their labels are read.
async function history(firstHeld = "yes", development = "yes") {
  await setup();
  await load(
    Array.from({ length: 50 }, (_, i) => {
      const time = new Date(Date.UTC(2029, 0, 1, 0, i)).toISOString();
      return `h${i},group${i},${time},item-h${i},${i === 35 ? firstHeld : development}`;
    }),
  );
}

const fresh = (id: number, answer = "yes", group = id) =>
  `p${id},new${group},${instant},item-p${id},${answer}`;
const replay = (...flags: string[]) => ok(shadow([...args(), "--live", ...flags], { oracle }));
const approve = () =>
  ok(
    freeze([...args(), "--approved-by", "Sam"], {
      print: () => {},
      ask: async () => gate.id,
    }),
  );
const label = (name: string, answer: string) =>
  ok(
    review([...args(), "--planned", "--reviewer", name], {
      print: () => {},
      ask: async () => answer,
    }),
  );

async function frozen(firstHeld = "yes") {
  await history(firstHeld);
  await replay();
  await approve();
}

it("keeps known cases out of a new policy's sample even when the desk clock runs ahead", async () => {
  await setup();
  await load([fresh(1)]);
  const ahead = (id: number, answer = "yes") => fresh(id, answer).replace(instant, "2030-01-02");
  await load([ahead(2), ahead(3), ahead(4), ahead(5), ahead(6, "pending")]);
  await replay("--limit", "2");
  await ok(
    freeze([...args(), "--act-above", "0.91"], { print: () => {}, ask: async () => gate.id }),
  );
  await load([ahead(6), fresh(7)]);

  expect(await report()).toMatchObject({
    cases: { development: 6, afterFreeze: 1 },
    toAsk: { ...none, prospective: 1 },
    planned: collecting,
  });
  const dry = JSON.parse(await ok(shadow([...args(), "--json"])));
  expect(dry).toMatchObject({ skippedHistory: 6, stages: { prospective: { asked: 1 } } });
  const run = JSON.parse(await replay("--json"));
  expect(run).toMatchObject({
    skippedHistory: 6,
    stages: { prospective: { asked: 1 } },
    rollout: { mode: "shadow", acceptance: { acts: 1 } },
  });
  await load([fresh(8), fresh(9), fresh(10), fresh(11)]);
  await replay();
  expect((await report()).stage).toBe("qualified");
});

it("blocks a legacy sample containing a development case, even after a saved promotion", async () => {
  await setup();
  await load([fresh(1)]);
  const approve = () =>
    ok(
      freeze([...args(), "--act-above", "0.91"], {
        print: () => {},
        ask: async () => gate.id,
      }),
    );
  const originalLock = async () => {
    const { skewedHistory: _, ...fields } = parseLock(await read("gate.lock.json"));
    return { ...fields, schema: "ratchet.lock/1" } as const;
  };
  await approve();
  const first = await originalLock();
  await load([fresh(2)]);
  await approve();
  const legacy = await originalLock();
  await load([fresh(3), fresh(4), fresh(5), fresh(6)]);
  // The first approval legitimately admits case two. The second already knew it.
  await write("gate.lock.json", serializeLock(first));
  await replay();
  const updated = parseLock(await read("gate.lock.json"));
  expect(updated.schema).toBe("ratchet.lock/1");
  expect(updated).not.toHaveProperty("skewedHistory");
  const { checkpoint } = updated;
  expect(checkpoint.mode).toBe("enforce");
  const saved = await read("ledger.jsonl");

  for (const state of [first.checkpoint, checkpoint]) {
    await write("gate.lock.json", serializeLock({ ...legacy, checkpoint: state }));
    expect(await report()).toMatchObject({
      stage: "frozen",
      problems: [expect.stringMatching(/development cases as planned acts/)],
      next: [person(/fresh evidence/, `freeze ${at()}`)],
    });
    const attempt = await shadow([...args(), "--live"], { oracle });
    expect(attempt.exitCode).toBe(2);
    expect(await read("ledger.jsonl")).toBe(saved);
  }
  await approve();
  expect(await report()).toMatchObject({ planned: collecting, toAsk: none });
});

it("distinguishes usage errors from a new directory and prints a single JSON report", async () => {
  expect(await status(["-h"])).toEqual({ exitCode: 0, output: STATUS_USAGE });
  for (const argv of [[], [...args(), "extra"], [...args(), "--live"]]) {
    expect((await status(argv)).exitCode).toBe(2);
  }
  expect(await report()).toEqual({
    dir,
    files: { gate: false, map: false, cases: false, holdout: false, ledger: false, lock: false },
    stage: "start",
    evidence: [],
    problems: [],
    waiting: [],
    next: [anyone(`init <export> ${at()}`)],
  });
  expect(await readdir(dir)).toEqual([]);
});

it("keeps an init scaffold in draft until a person sorts the values and identifies people", async () => {
  await ok(init(["examples/cases/refunds.csv", ...args()]));
  const draft = await report();
  expect(draft.files).toEqual({
    gate: true,
    map: true,
    cases: false,
    holdout: false,
    ledger: false,
    lock: false,
  });
  expect(draft.stage).toBe("draft");
  for (const field of [
    "answer.unsorted",
    "answer.by.person",
    "selection.kind",
    "answer.exposed",
    "question.prompt",
  ]) {
    expect(draft.waiting).toContainEqual(expect.stringContaining(field));
  }
  expect(draft.next).toEqual([person(/map\.json/)]);
  expect(await ok(status(args()))).not.toContain("ready to ingest");
  await write("gate.json", gate);
  for (const blocker of [{ unsorted: ["later"] }, { by: { from: "staff", person: [] } }]) {
    await write("map.json", { ...map, answer: { ...map.answer, ...blocker } });
    expect(await report()).toMatchObject({ stage: "draft", next: [person(/map\.json/)] });
  }
});

it("reserves open declarations for a person while allowing a preview once the blockers are gone", async () => {
  await setup();
  await write("map.json", {
    ...map,
    selection: { kind: "unknown" },
    answer: { ...map.answer, exposed: "unknown" },
  });
  const preview = anyone(`ingest <export> ${at()} --preview`);
  expect(await report()).toMatchObject({
    stage: "ingest",
    waiting: [expect.stringContaining("selection.kind"), expect.stringContaining("answer.exposed")],
    next: [person(/declarations/), preview],
  });
  await write("map.json", map);
  expect(await report()).toMatchObject({ stage: "ingest", waiting: [], next: [preview] });
});

it("sends projection errors to validate and leaves the placeholder question to a person", async () => {
  await history();
  await write("gate.json", {
    ...gate,
    state: { entries: [{ name: "item", from: "absent", as: "field" }] },
  });
  const validate = anyone(`validate ${at()} --render 3`);
  expect(await report()).toMatchObject({
    stage: "draft",
    problems: expect.arrayContaining([expect.stringContaining("Projection failed")]),
    next: [validate],
  });
  await write("gate.json", {
    ...gate,
    question: { ...gate.question, prompt: `${PLACEHOLDER} decide` },
  });
  expect(await report()).toMatchObject({
    stage: "draft",
    problems: [expect.stringContaining("placeholder")],
    waiting: [expect.stringContaining("question.prompt")],
    next: [person(/gate\.json/), validate],
  });
});

it("distinguishes a dry preview, a partial replay, and evidence ready for personal approval", async () => {
  await history();
  expect(await report()).toEqual({
    dir,
    gate: gate.id,
    stage: "develop",
    files: { map: true, gate: true, cases: true, holdout: true, lock: false, ledger: false },
    cases: {
      development: 35,
      sealed: 15,
      afterFreeze: 0,
      readable: 35,
      unanswered: 0,
      answers: { blind: 0, census: 35, moment: 0, consequence: 0 },
    },
    toAsk: { ...none, development: 35 },
    evidence: [],
    problems: [],
    waiting: [],
    next: [anyone(`shadow ${at()}`, /dry run/), live()],
  });
  await replay("--limit", "10");
  expect(await report()).toMatchObject({
    stage: "develop",
    toAsk: { ...none, development: 25 },
    next: [live()],
  });
  await replay();
  const ready = await report();
  expect(ready).toMatchObject({
    stage: "freeze",
    toAsk: none,
    next: [person(/approval/, `freeze ${at()}`)],
  });
  expect(ready.evidence).toEqual([
    expect.stringMatching(/^estimated .*35 labelled unselected rows/),
    expect.stringMatching(/^act above /),
    expect.stringMatching(/fixed-sequence bar.*group counted once/),
  ]);
  expect(ready.planned).toBeUndefined();
  expect(await ok(status(args()))).toContain("yours: the development rows support a bar");
});

it("sends a fully replayed gate without a bar back to development", async () => {
  await history("no", "no");
  await replay();
  const result = await report();
  expect(result).toMatchObject({
    stage: "develop",
    toAsk: none,
    next: [anyone(`report ${at()}`, /no bar reaches/)],
  });
  expect(result.evidence).toContainEqual(expect.stringMatching(/^no act bar/));
  expect(result.evidence.join(" ")).not.toContain("Both bars above keep the promise");
});

it("does not invite a freeze when development spans two recorded model versions", async () => {
  await history();
  await replay("--limit", "15");
  const changed: Oracle = {
    id: rules.id,
    decide: async (s, qs) =>
      (await rules.decide(s, qs)).map((d) => ({ ...d, model: "test/desk-2" })),
  };
  await ok(shadow([...args(), "--live"], { oracle: changed }));
  expect(await report()).toMatchObject({
    stage: "develop",
    toAsk: none,
    problems: [expect.stringMatching(/more than one model/)],
    next: [anyone(`report ${at()}`, /model/)],
  });
  const result = await freeze(args(), { print: () => {}, ask: async () => gate.id });
  expect(result.exitCode).toBe(2);
  expect(result.output).toContain("more than one model");
});

it.each([
  { confidence: 0.8, n: 3, ready: true },
  { confidence: 0.99, n: 5, ready: false },
])(
  "agrees with freeze at the gate's own confidence of $confidence",
  async ({ confidence, n, ready }) => {
    await setup();
    await write("gate.json", { ...gate, plan: { ...gate.plan, confidence } });
    await load(Array.from({ length: n }, (_, i) => `h${i},g${i},2029-01-01,item-${i},yes`));
    await replay();
    const result = await report();
    const decision = await freeze(args(), { print: () => {}, ask: async () => gate.id });
    expect(decision.exitCode, decision.output).toBe(ready ? 0 : 2);
    expect(result.stage).toBe(ready ? "freeze" : "develop");
    expect(result.next).toEqual([
      ready ? person(/approval/, `freeze ${at()}`) : anyone(`report ${at()}`),
    ]);
  },
);

it("pauses a sealed replay when the model omits its ID and resumes only the unused cases", async () => {
  await frozen();
  await load([fresh(1)]);
  const missing = {
    expected: "test/desk-1",
    recorded: null,
    stage: "holdout",
    remaining: { holdout: 14, prospective: 1 },
  };
  const liveArgs = [...args(), "--live", "--json"];
  const first = await ok(shadow([...liveArgs, "--limit", "3"], { oracle: rules }));
  expect(JSON.parse(first)).toMatchObject({
    pinMismatch: missing,
    stages: { holdout: { asked: 1, labels: { census: 0 } }, prospective: { asked: 0 } },
    checkpoint: { mode: "shadow" },
    next: `ratchet shadow ${at()} --resume-pin --limit 3`,
  });
  const ledger = await read("ledger.jsonl");
  const providerFor = vi.spyOn(provider, "liveOracle");
  const dry = await ok(shadow(args()));
  const preview = await ok(
    shadow([...args(), "--resume-pin", "--frozen", "--budget", "0.2", "--limit", "2", "--json"]),
  );
  expect(JSON.parse(preview)).toMatchObject({
    dryRun: true,
    pinMismatch: missing,
    stages: { holdout: { asked: 2 } },
    next: `ratchet shadow ${at()} --live --frozen --resume-pin --budget 0.2 --limit 2`,
  });
  const blocked = await ok(shadow(liveArgs));
  expect(providerFor).not.toHaveBeenCalled();
  expect(JSON.parse(blocked)).toMatchObject({
    pinMismatch: missing,
    stages: { holdout: { asked: 0 } },
  });
  expect(await report()).toMatchObject({
    stage: "frozen",
    pinMismatch: missing,
    toAsk: none,
    next: [person(/restore the pinned model/, `shadow ${at()} --resume-pin`)],
  });
  const text = await ok(status(args()));
  for (const view of [dry, text]) {
    expect(view).toContain('Expected "test/desk-1", received no model ID');
  }
  for (const view of [first, dry, preview, blocked, text]) expect(view).not.toContain("item-h35");
  expect(await read("ledger.jsonl")).toBe(ledger);

  const resumed = JSON.parse(await replay("--resume-pin", "--json"));
  expect(resumed).toMatchObject({
    stages: {
      holdout: { asked: 14, already: 1, repaired: 0, excludedByPin: 1 },
      prospective: { asked: 1 },
    },
    rollout: { mode: "shadow", acceptance: { status: "collecting", acts: 1 } },
  });
  const recovered = await report();
  expect(recovered.pinMismatch).toBeUndefined();
  expect(recovered.evidence).toContainEqual(expect.stringContaining("excludes 1 recorded answer"));
  expect((await shadow([...liveArgs, "--resume-pin"])).exitCode).toBe(2);
  expect(providerFor).not.toHaveBeenCalled();
});

it("returns a qualified gate to shadow when the last available answer has a new model", async () => {
  await frozen();
  await load([1, 2, 3, 4, 5].map((i) => fresh(i)));
  await replay();
  expect((await report()).stage).toBe("qualified");
  await load([fresh(6)]);
  const changed: Oracle = {
    id: oracle.id,
    decide: async (s, qs) =>
      (await oracle.decide(s, qs)).map((d) => ({ ...d, model: "test/desk-2" })),
  };
  const last = await ok(shadow([...args(), "--live", "--json"], { oracle: changed }));
  expect(JSON.parse(last)).toMatchObject({
    pinMismatch: { recorded: "test/desk-2", remaining: { holdout: 0, prospective: 0 } },
    rollout: { mode: "shadow" },
    checkpoint: { mode: "shadow" },
    next: `ratchet status ${at()}`,
  });
  expect(await report()).toMatchObject({
    stage: "frozen",
    next: [person(/ingest new decisions/)],
  });
  for (const view of [await ok(status(args())), await ok(shadow(args()))]) {
    expect(view).toContain("No cases remain.");
    expect(view).not.toContain("with cases still to replay");
    expect(view).not.toContain("--resume-pin");
  }
});

it("keeps sealed review separate from the grouped plan, reports its pace and saves a blind pass only on replay", async () => {
  await frozen("pending");
  const locked = await report();
  const approved = parseLock(await read("gate.lock.json"));
  expect(locked).toMatchObject({
    stage: "frozen",
    toAsk: { ...none, holdout: 15 },
    planned: collecting,
    frozen: {
      at: instant,
      by: "Sam",
      actAbove: approved.gate.policy.actAbove,
      bar: "exact",
      pin: "test/desk-1",
      candidate: false,
    },
    next: [live()],
  });
  await replay();
  const sealed = await report();
  expect(sealed).toMatchObject({
    stage: "qualifying",
    planned: collecting,
    toAsk: none,
    next: [blind(/1 acts? of the sealed holdout/), later()],
  });
  expect(sealed.evidence).toContainEqual(
    expect.stringContaining("historical backtest awaiting labels: 1 of 5"),
  );
  await label("Jo", "y");
  await load([fresh(1), fresh(2, "yes", 1), fresh(3)]);
  const pending = await report();
  expect(pending).toMatchObject({
    stage: "frozen",
    toAsk: { ...none, prospective: 3 },
    cases: { afterFreeze: 3, development: 35 },
    planned: collecting,
    next: [live()],
  });
  expect(pending.evidence).toContainEqual(expect.stringMatching(/^backtested .*shadow only/));
  await replay();
  expect((await report()).planned).toEqual({ ...collecting, acts: 2 });
  const clock = { now: () => new Date("2030-01-04T00:00:00Z") };
  expect(await ok(status(args(), clock))).toContain(
    "2 of 5 acts collected; at 0.7 a day since the freeze, about 5 more days",
  );
  vi.setSystemTime(clock.now());
  expect(await report()).toMatchObject({
    stage: "qualifying",
    planned: { ...collecting, acts: 2, perDay: 2 / 3, daysLeft: 5 },
    next: [later()],
  });
  await load([fresh(4), fresh(5), fresh(6, "pending")]);
  await replay();
  const waiting = await report();
  expect(waiting.stage).toBe("labels");
  expect(waiting.planned).toEqual({ status: "awaiting-labels", acts: 5, needed: 5, unlabelled: 1 });
  expect(waiting.cases).toMatchObject({ afterFreeze: 6, readable: 40, unanswered: 1 });
  expect(waiting.next).toEqual([blind(/review them blind/)]);
  expect(waiting.next[0]?.why).not.toContain("--reviewer");

  const before = await read("gate.lock.json");
  await label("Jo", "y");
  const accepted = { status: "accepted", acts: 5, needed: 5 };
  expect(await report()).toMatchObject({
    stage: "qualified",
    planned: accepted,
    toAsk: none,
    next: [save(), enforce()],
  });
  expect(await read("gate.lock.json")).toBe(before);
  // Saving the result alone sends nothing and needs no key.
  await ok(shadow([...args(), "--live"]));
  expect(parseLock(await read("gate.lock.json")).checkpoint.mode).toBe("enforce");
  const saved = await report();
  expect(saved).toMatchObject({ stage: "qualified", planned: accepted, next: [enforce()] });
  expect(saved.evidence).toContainEqual(expect.stringMatching(/^measured .*5 acts, 0 wrong/));

  // A plan edit keeps the question and policy hashes. It must not inherit the old test.
  const lock = await read("gate.lock.json");
  await write("gate.json", { ...approved.gate, plan: { ...gate.plan, confidence: 0.9 } });
  const candidate = await report();
  expect(candidate.frozen?.candidate).toBe(true);
  expect(candidate.planned).toBeUndefined();
  expect(candidate.evidence.join("\n")).not.toMatch(/measured|backtested|historical backtest/);
  expect(await read("gate.lock.json")).toBe(lock);
});

it("directs a census-only plan to later answers, then notices repairs that need no provider", async () => {
  await history();
  await write("gate.json", { ...gate, labels: { sources: ["census"] } });
  await replay();
  await approve();
  await load([fresh(1), fresh(2), fresh(3), fresh(4), fresh(5, "pending")]);
  await replay();
  expect(await report()).toMatchObject({
    stage: "labels",
    planned: { unlabelled: 1 },
    next: [anyone(`ingest <later export> ${at()}`, /census/)],
  });
  await load([fresh(5)]);
  expect(await report()).toMatchObject({
    stage: "frozen",
    planned: { status: "awaiting-labels", unlabelled: 1 },
    toAsk: none,
    next: [anyone(`shadow ${at()} --live`, /1 .*answer.*asks nothing new/)],
  });
  await ok(shadow([...args(), "--live"]));
  expect(await report()).toMatchObject({ stage: "qualified", next: [enforce()] });
});

it("waits for a different reviewer under confirm-wrong, then reports a confirmed rejection even after restart", async () => {
  await frozen();
  await load([fresh(1, "no"), fresh(2), fresh(3), fresh(4), fresh(5)]);
  await replay();
  const disputed = {
    stage: "labels",
    planned: { status: "awaiting-labels", acts: 5, needed: 5, unlabelled: 1, disputed: 1 },
    next: [blind(/"wrong".*--reviewer who has not labelled/)],
  };
  expect(await report()).toMatchObject(disputed);
  await label("Jo", "y");
  expect(await report()).toMatchObject(disputed);
  await label("Lee", "n");
  const trail = anyone(`trail ${at()}`, /failed.*stays in shadow/);
  const rejected = { stage: "rejected", planned: { status: "rejected", acts: 5, needed: 5 } };
  expect(await report()).toMatchObject({ ...rejected, next: [save(), trail] });
  // A new export makes the same --live command a provider call again.
  await load([fresh(6)]);
  const pending = await report();
  expect(pending).toMatchObject({
    stage: "frozen",
    planned: rejected.planned,
    toAsk: { ...none, prospective: 1 },
    next: [live()],
  });
  expect(pending.next[0]?.why).toMatch(/lock does not record/);
  await replay();
  expect(parseLock(await read("gate.lock.json")).checkpoint).toMatchObject({
    mode: "shadow",
    rejected: true,
  });
  expect(await report()).toMatchObject({ ...rejected, next: [trail] });
});

it.each(["desk", "alternative"])(
  "treats an edited gate (%s) as a candidate without opening the frozen replay",
  async (id) => {
    await frozen();
    const before = await read("gate.lock.json");
    await write("gate.json", {
      ...gate,
      id,
      question: { ...gate.question, prompt: "Accept this request?" },
    });
    const result = await report();
    expect(result).toMatchObject({
      stage: "develop",
      gate: id,
      frozen: { candidate: true, at: instant, by: "Sam" },
      toAsk: { ...none, development: 35 },
      waiting: [expect.stringMatching(/new candidate.*unchanged.*shadow --frozen/)],
    });
    expect(result.next).toEqual(id === "desk" ? [live()] : [anyone(`shadow ${at()}`), live()]);
    expect(result.planned).toBeUndefined();
    expect(await read("gate.lock.json")).toBe(before);
  },
);

async function snapshot() {
  const files = await readdir(dir);
  return Object.fromEntries(
    await Promise.all(files.map(async (name) => [name, await readFile(path(name))])),
  );
}

it("asks no oracle and leaves every file byte-for-byte intact even with requests outstanding", async () => {
  await frozen();
  await load([fresh(1)]);
  const decide = vi.fn(() => {
    throw new Error("unexpected oracle request");
  });
  const trap = { id: "trap", decide };
  // Trap both the CLI provider factory and the oracle used inside the restored engine.
  const factory = vi.spyOn(provider, "liveOracle").mockReturnValue(trap);
  const engineOracle = vi.spyOn(oracles, "failOpen").mockReturnValue(trap);
  const before = await snapshot();
  expect((await report()).toAsk).toEqual({ development: 0, holdout: 15, prospective: 1 });
  expect(await ok(status(args()))).toContain("15 sealed, 1 after the freeze");
  expect(await snapshot()).toEqual(before);
  expect(factory).not.toHaveBeenCalled();
  expect(engineOracle).toHaveBeenCalled();
  expect(decide).not.toHaveBeenCalled();
});

it.each(["map", "gate"])("reports a malformed %s with the relevant schema", async (file) => {
  await setup();
  await write(`${file}.json`, "{");
  expect(await report()).toMatchObject({
    stage: "draft",
    problems: [expect.stringContaining(`${file}:`)],
    next: [anyone(`schema ${file}`)],
  });
});

it.each([
  ["cases.jsonl", "cases"],
  ["ledger.jsonl", "ledger"],
  ["gate.lock.json", "lock"],
])("stops at a damaged %s instead of recommending ingest, replay or freeze", async (file, kind) => {
  await frozen();
  await write(file, "invalid\n");
  const damaged = await report();
  expect(damaged.stage).toBe("draft");
  expect(damaged.problems).toContainEqual(expect.stringContaining(`${kind}:`));
  expect(damaged.next).toEqual([anyone(`status ${at()}`, /repair|restore/i)]);
});

it("asks for a compatible reader when the lock version is newer", async () => {
  await setup();
  await write("gate.lock.json", { schema: "ratchet.lock/3" });
  const result = await report();
  expect(result.problems).toEqual([
    expect.stringMatching(/unsupported.*ratchet\.lock\/3.*upgrade/i),
  ]);
  expect(result.next).toEqual([anyone(`status ${at()}`, /reader/)]);
  expect(JSON.stringify(result)).not.toMatch(/restore|checksum/i);
});

it("reports an unreadable file alongside other problems instead of treating it as missing", async () => {
  await setup();
  await mkdir(path("cases.jsonl"));
  await write("ledger.jsonl", "{bad line}\n");
  const result = await report();
  expect(result.stage).toBe("draft");
  expect(result.problems).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/cases.*not a file/),
      expect.stringMatching(/ledger.*unreadable/),
    ]),
  );
  expect(result.next).toEqual([anyone(`status ${at()}`, /repair|restore/i)]);
});

it("flags malformed decision fields before using them for replay or a bar", async () => {
  await history();
  await replay();
  const lines = (await read("ledger.jsonl")).trimEnd().split("\n");
  const first = JSON.parse(lines[0] as string);
  for (const bad of [{ go: 2 }, { tags: [null] }, { verdict: { kind: "judge", pYes: "high" } }]) {
    lines[0] = JSON.stringify({ ...first, record: { ...first.record, ...bad } });
    await write("ledger.jsonl", lines.join("\n"));
    expect(await report()).toMatchObject({
      stage: "draft",
      problems: [expect.stringMatching(/^ledger:/)],
      next: [anyone(`status ${at()}`, /repair|restore/i)],
    });
  }
});

it("reports a denied read even when the file exists", async () => {
  await setup();
  // Permission bits are unreliable across Windows and privileged CI workers.
  vi.mocked(readFile).mockRejectedValueOnce(
    Object.assign(new Error("access denied"), { code: "EACCES" }),
  );
  expect(await report()).toMatchObject({
    stage: "draft",
    files: { map: true },
    problems: [expect.stringMatching(/map:.*access denied/)],
    next: [anyone("schema map")],
  });
});

it("never echoes a sealed parser diagnostic through another file flag", async () => {
  await history();
  const first = JSON.parse((await read("holdout.jsonl")).split("\n")[0] as string);
  await write("holdout.jsonl", { ...first, "SECRET-key": "SECRET-input" });
  for (const flag of ["--cases", "--gate", "--map", "--lock"]) {
    const output = await ok(status([...args(), flag, path("holdout.jsonl"), "--json"]));
    expect(output).not.toContain("SECRET");
    expect(JSON.parse(output).problems).toContainEqual(expect.stringContaining("holdout"));
  }
});

it.each([false, true])(
  "redacts malformed sealed events, even fold errors (frozen = %s)",
  async (locked) => {
    await history();
    if (locked) {
      await replay();
      await approve();
    }
    const first = JSON.parse((await read("holdout.jsonl")).split("\n")[0] as string);
    const secret = { ...first, id: "SECRET-case", input: { item: "SECRET-input" } };
    for (const bad of [
      "SECRET-bad-json",
      JSON.stringify({ ...secret, split: "dev" }),
      [secret, { ...secret, input: { item: "different" } }]
        .map((c) => JSON.stringify(c))
        .join("\n"),
    ]) {
      await write("holdout.jsonl", bad);
      const result = await report();
      expect(result.problems).toEqual(["holdout.jsonl does not read as sealed cases"]);
      expect(result.next).toEqual([anyone(`status ${at()}`, /repair|restore/i)]);
      expect(JSON.stringify(result)).not.toContain("SECRET");
      const text = await ok(status(args()));
      expect(text).toContain("Problems");
      expect(text).not.toContain("SECRET");
    }
  },
);
