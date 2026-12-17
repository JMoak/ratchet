/**
 * `ratchet init`: read an export of decisions already made and write the two files that onboard
 * it, most of the way there. The profile and the roles come from `cases/profile.ts`, in code;
 * this module turns them into a map file and a gate file and says what is left.
 *
 * It proposes and never decides the facts that determine what the answers are worth. Which
 * cases the file holds (`selection.kind`) and whether the person had seen a suggestion
 * (`answer.exposed`) are written as "unknown" every time, however plain the file looks; values
 * that do not plainly read as yes or no are left unsorted, which ingest refuses; and who among
 * the deciders is a person is left empty, which yields no answers. Each default is the one that
 * earns nothing, so a tool, or an agent driving it, cannot turn an unexamined export into labels
 * a bar is fitted on (invariant 5). The same reasoning leaves `reversible` false (invariant 6)
 * and writes no floor: a floor is a person's rule.
 */

import { mkdir, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { requiredActs } from "../acceptance.ts";
import { CaseError } from "../cases/case.ts";
import {
  type ColumnType,
  type EntrySpec,
  GATE_SCHEMA,
  type GateFile,
  MAP_SCHEMA,
  type MapAnswer,
  type MapColumn,
  type MapFile,
  type MapObservation,
  PLACEHOLDER,
} from "../cases/files.ts";
import { parseGateFile } from "../cases/gatefile.ts";
import { parseMapFile } from "../cases/map.ts";
import {
  type ColumnProfile,
  type ExportProfile,
  type Proposals,
  profileExport,
  proposeRoles,
  type RoleProposal,
  readsYesNo,
  type ValueCount,
} from "../cases/profile.ts";
import { type ExportFormat, exportFormat, readExport } from "../cases/read.ts";
import type { Band } from "../recipes/digest.ts";
import { CliError, type Parsed, parseArgs, requiredString } from "./args.ts";
import { type CommandResult, runCommand, table } from "./common.ts";
import { readTextFile, WORKDIR_FILES } from "./workdir.ts";

export const INIT_USAGE = `Usage: ratchet init <export> --dir <dir> [--task <id>] [--format csv|jsonl] [--json] [--force]

Read a CSV or JSON Lines export of decisions already made, profile its columns in code (no
model is asked) and write three files into --dir: map.json (how its columns become cases),
gate.json (a draft gate) and profile.json (what was found). Every role is a guess with its
reason, to be checked.

Some things are never guessed, because they decide what the answers are worth and only a
person knows them. selection.kind (which cases the file holds) and answer.exposed (had the
person seen a suggestion) are written as "unknown". Answer values that do not plainly read
as yes or no go under answer.unsorted, which ingest refuses until a person sorts them, and
answer.by.person is left empty, so no row answers until someone says which deciders are
people. The question is a placeholder, reversible is false and there are no floors.

  --dir <dir>          Where to write. Created if missing.
  --task <id>          The decision's id in cases and ledger rows. Default: the file's name.
  --format csv|jsonl   Override the .csv, .jsonl or .ndjson extension.
  --json               Print the profile, the proposals and what is left as one JSON object.
  --force              Replace map.json, gate.json and profile.json if they exist.

Exit codes: 0 ok, 2 usage error, unreadable export, or files that already exist.
`;

/** The profile and the proposals, kept beside the map and the gate for a person or an agent to read. */
export const PROFILE_FILE = "profile.json";

export interface ScaffoldOptions {
  /** The decision's id: the map's task and the gate's id. */
  readonly task: string;
  /** The export's file name, for the gate file's notes and the answers' source. */
  readonly source: string;
}

/** How one case input reaches the state, or why it does not. */
export interface Evidence {
  readonly input: string;
  readonly shown: "field" | "band" | "days" | "present" | "untrusted" | "operand" | "left out";
  readonly how: string;
}

export interface Scaffold {
  readonly map: MapFile;
  readonly gate: GateFile;
  readonly evidence: readonly Evidence[];
}

/** Something the scaffold would not guess, with what leaving it costs and what each answer earns. */
export interface OpenItem {
  readonly file: "map.json" | "gate.json";
  readonly path: string;
  /** What the scaffold wrote there. */
  readonly written: unknown;
  /** The question to put to the person who knows how the work was done. */
  readonly ask: string;
  /** What it costs to leave it as written. */
  readonly left: string;
  /** Each honest answer, and what it earns. */
  readonly answers?: Readonly<Record<string, string>>;
  /** What the export holds that bears on it. */
  readonly seen?: readonly ValueCount[];
  /** Something adjacent the person should know while answering (the route, what was sorted). */
  readonly also?: string;
}

export interface InitReport {
  readonly export: string;
  readonly format: ExportFormat;
  readonly rows: number;
  readonly dir: string;
  readonly task: string;
  readonly files: { readonly map: string; readonly gate: string; readonly profile: string };
  readonly profile: ExportProfile;
  readonly proposals: Proposals;
  readonly evidence: readonly Evidence[];
  readonly open: readonly OpenItem[];
  /** The decisions that are the person's, in the order to make them. */
  readonly decisions: readonly string[];
  readonly next: string;
}

/** A raw date as the gate compiler recognises one in a field: showing it needs a signed waiver. */
const RAW_DATE = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}.*)?$/;

const quoted = (values: readonly string[]): string =>
  values.map((v) => JSON.stringify(v)).join(", ");

/** A pointer names its input by its path in dots; anything else keeps the column's own name. */
function inputName(column: string, format: ExportFormat, used: Set<string>): string {
  const base =
    format === "jsonl" && column.startsWith("/")
      ? column
          .slice(1)
          .split("/")
          .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"))
          .join(".")
      : column;
  let name = base.trim() === "" ? "value" : base;
  for (let i = 2; used.has(name); i++) name = `${base} (${i})`;
  used.add(name);
  return name;
}

/**
 * Bands for a number, cut where the file's own values fall: at each value when there are few,
 * else at the quartiles rounded to two figures. They say where this export's numbers lie and
 * nothing about the policy, so the person replaces them with the limits the decision turns on.
 */
function bandsFor(
  p: ColumnProfile,
): { readonly bands: Band[]; readonly above: string } | undefined {
  const r = p.number;
  if (r === undefined || r.min === r.max) return undefined;
  const inside = (xs: readonly number[]): number[] =>
    [...new Set(xs)].filter((x) => x >= r.min && x < r.max).sort((a, b) => a - b);
  const two = (x: number): number => {
    const rounded = Number(x.toPrecision(2));
    return r.integers ? Math.round(rounded) : rounded;
  };
  let cuts =
    p.values !== undefined && p.distinct <= 8
      ? inside(p.values.map((v) => Number(v.value)))
      : inside([r.p25, r.p50, r.p75].map(two));
  if (cuts.length === 0) cuts = inside([r.p25, r.p50, r.p75]);
  if (cuts.length === 0) cuts = [r.min];
  const bands = cuts.map((cut, i) => ({
    upTo: cut,
    label: i === 0 ? `${cut} or less` : `over ${cuts[i - 1]} through ${cut}`,
  }));
  return { bands, above: `over ${cuts.at(-1)}` };
}

/**
 * The map and the gate file an export's profile and proposals suggest. Pure. Both results pass
 * the strict parsers; the map is refused by `applyMap` while it lists unsorted values and the
 * gate by `validateGate` while its question is a placeholder, and those are the only refusals.
 * Throws `CaseError` when the export has no column that can be an id, or nothing to show.
 */
export function scaffold(
  profile: ExportProfile,
  proposals: Proposals,
  options: ScaffoldOptions,
): Scaffold {
  const { task } = options;
  if (proposals.id === undefined) {
    throw new CaseError(
      "no column can serve as a case id: none is unique on every row or named like an id. Add an id that stays the same across exports and run init again.",
    );
  }
  const columns = new Map(profile.columns.map((c) => [c.column, c]));
  const column = (name: string): ColumnProfile => columns.get(name) as ColumnProfile;
  const of = (role: RoleProposal["role"]): RoleProposal[] =>
    proposals.roles.filter((r) => r.role === role);

  // The decision time is an input only as the far end of a day count; it is never shown.
  const time = proposals.time;
  const counted =
    time !== undefined &&
    proposals.roles.some((r) => r.role === "input" && column(r.column).type === "date");

  const used = new Set<string>();
  const input: Record<string, MapColumn> = {};
  const evidence: Evidence[] = [];
  const entries: EntrySpec[] = [];
  const names = new Set<string>();
  const entryName = (wanted: string): string => {
    let name = wanted;
    for (let i = 2; names.has(name); i++) name = `${wanted} (${i})`;
    names.add(name);
    return name;
  };
  let timeInput: string | undefined;
  const dated: { readonly name: string; readonly at: number }[] = [];

  for (const r of proposals.roles) {
    const p = column(r.column);
    if (r.role === "time" && counted) {
      timeInput = inputName(r.column, profile.format, used);
      input[timeInput] = { from: r.column, type: "date" };
      evidence.push({
        input: timeInput,
        shown: "operand",
        how: "not shown; other dates are counted in days up to it",
      });
      continue;
    }
    if (r.role !== "input" && r.role !== "text") continue;
    const name = inputName(r.column, profile.format, used);
    input[name] = { from: r.column, type: p.type as ColumnType };
    const leave = (how: string): void => {
      evidence.push({ input: name, shown: "left out", how });
    };
    if (p.distinct === 1 && p.filled === profile.rows) {
      leave("one value on every row, so it tells a model nothing");
    } else if (p.type === "text") {
      const longest = p.length?.max ?? 0;
      const maxChars = Math.min(4000, Math.max(1000, Math.ceil((longest * 1.5) / 500) * 500));
      entries.push({ name: entryName(name), as: "untrusted", from: name, maxChars });
      evidence.push({
        input: name,
        shown: "untrusted",
        how: `free text as an untrusted span, cut at ${maxChars} characters${
          longest > maxChars ? ` (the longest here is ${longest})` : ""
        }`,
      });
    } else if (p.type === "boolean") {
      entries.push({ name: entryName(name), as: "field", from: name });
      evidence.push({ input: name, shown: "field", how: "as written" });
    } else if (p.type === "string") {
      if (p.hint !== undefined) leave(p.hint);
      else if (p.values === undefined) {
        leave(
          `${p.distinct} distinct values, so it reads as an identifier or a name; show it as an untrusted span only if the decision turns on it`,
        );
      } else if (p.values.some((v) => RAW_DATE.test(v.value))) {
        leave("some values read as dates, and a raw date is never shown without a waiver");
      } else {
        entries.push({ name: entryName(name), as: "field", from: name });
        evidence.push({ input: name, shown: "field", how: "as written" });
      }
    } else if (p.type === "number") {
      const cut = bandsFor(p);
      if (cut !== undefined) {
        entries.push({ name: entryName(name), as: "digest", op: "band", from: name, ...cut });
        evidence.push({
          input: name,
          shown: "band",
          how: [...cut.bands.map((b) => b.label), cut.above].join(" / "),
        });
      } else {
        entries.push({ name: entryName(name), as: "digest", op: "present", from: name });
        evidence.push({
          input: name,
          shown: "present",
          how: "whether it has a value; it only ever holds one",
        });
      }
    } else if (p.type === "date") {
      dated.push({ name, at: evidence.length });
      evidence.push({ input: name, shown: "left out", how: "" });
    }
  }
  // Dates are placed once the decision time's own input name is known, whatever the column order.
  for (const d of dated) {
    if (timeInput === undefined) {
      evidence[d.at] = {
        input: d.name,
        shown: "left out",
        how: "a date with no decision time to count days to, and a raw date is never shown",
      };
      continue;
    }
    const name = entryName(`${d.name} to ${timeInput}`);
    entries.push({ name, as: "digest", op: "days", from: d.name, to: timeInput });
    evidence[d.at] = {
      input: d.name,
      shown: "days",
      how: `whole days from ${d.name} to ${timeInput}, counted in code; add "window" to state it against a limit`,
    };
  }
  // The state is rendered in entry order, trusted lines first: put the day counts where their
  // columns stood, not after everything else.
  const order = Object.keys(input);
  entries.sort((a, b) => order.indexOf(a.from) - order.indexOf(b.from));
  if (entries.length === 0) {
    throw new CaseError(
      "nothing is left to show a model: every column is an id, a time, a group, the answer, recorded later, constant or unreadable. Check the proposals with --json, or write the map by hand (ratchet schema map).",
    );
  }

  let answer: MapAnswer | undefined;
  let yes: string[] = [];
  let no: string[] = [];
  if (proposals.answer !== undefined) {
    const p = column(proposals.answer);
    const all = (p.values ?? []).map((v) => v.value);
    const values: Record<string, boolean> = {};
    const unsorted: string[] = [];
    for (const v of all) {
      const truth = readsYesNo(v, all);
      if (truth === undefined) unsorted.push(v);
      else values[v] = truth;
    }
    // An empty cell is not plainly "no answer": in some exports it means no.
    if (p.filled < profile.rows) unsorted.push("");
    yes = all.filter((v) => values[v] === true);
    no = all.filter((v) => values[v] === false);
    const stem = basename(options.source, extname(options.source)).replace(
      /[^A-Za-z0-9._-]+/g,
      "-",
    );
    answer = {
      from: proposals.answer,
      values,
      ...(unsorted.length > 0 ? { unsorted } : {}),
      ...(proposals.answerTime !== undefined ? { at: proposals.answerTime } : {}),
      source: `export:${stem.replace(/^-+|-+$/g, "") || "file"}`,
      route: "direct",
      exposed: "unknown",
      ...(proposals.note !== undefined ? { note: proposals.note } : {}),
      ...(proposals.decider !== undefined ? { by: { from: proposals.decider, person: [] } } : {}),
    };
  }

  const properties = new Set<string>();
  const observations: MapObservation[] = of("later").map((r) => ({
    property: inputName(r.column, profile.format, properties),
    from: r.column,
    type: column(r.column).type as ColumnType,
  }));

  const map: MapFile = {
    schema: MAP_SCHEMA,
    task,
    id: proposals.id,
    ...(time !== undefined ? { at: time } : {}),
    ...(proposals.group !== undefined ? { group: proposals.group } : {}),
    selection: { kind: "unknown" },
    input,
    ...(answer !== undefined ? { answer } : {}),
    ...(observations.length > 0 ? { observations } : {}),
  };

  const meaning =
    answer === undefined
      ? ""
      : yes.length > 0 || no.length > 0
        ? ` As map.json sorts the answers, ${[
            yes.length > 0 ? `yes must mean ${answer.from} is ${quoted(yes)}` : "",
            no.length > 0 ? `no must mean ${quoted(no)}` : "",
          ]
            .filter(Boolean)
            .join(" and ")}.`
        : ` Then sort the values of ${answer.from} in map.json so that true means yes.`;
  const left = evidence.filter((e) => e.shown === "left out").map((e) => e.input);
  const gate: GateFile = {
    schema: GATE_SCHEMA,
    id: task,
    task,
    question: {
      kind: "judge",
      id: `${task}.question`,
      prompt: `${PLACEHOLDER} write the one yes-or-no question a careful colleague would answer for each case, in English, with the policy in it: the limits, the windows and what counts as an exception.${meaning}`,
    },
    state: { entries },
    floors: [],
    reversible: false,
    policy: { actAbove: 0.95 },
    promise: 0.95,
    plan: { maxPerGroup: 1 },
    notes: `Scaffolded by ratchet init from ${options.source}. The question is unwritten, reversible is false until a person says the action can be undone, there are no floors, and the act bar is provisional until fitted on development cases. Bands are cut where the file's values fall, not at the policy's limits.${
      left.length > 0 ? ` Left out of the state: ${left.join(", ")}.` : ""
    }`,
  };
  return { map, gate, evidence };
}

/**
 * What the scaffold would not guess. First the two declarations `docs/design/cases.md` reserves
 * for a person, which decide what the answers are worth: nothing refuses a file that leaves them
 * unknown, so they are the ones a reader must not skip. Then what decides which rows have an
 * answer at all, and last the question itself.
 */
export function openItems(profile: ExportProfile, built: Scaffold): OpenItem[] {
  const { map, gate } = built;
  const columns = new Map(profile.columns.map((c) => [c.column, c]));
  const worth: OpenItem[] = [];
  const counts: OpenItem[] = [];
  const a = map.answer;
  if (a === undefined) {
    counts.push({
      file: "map.json",
      path: "answer",
      written: null,
      ask: "Which column holds what was decided?",
      left: "the cases can be replayed and nothing can be measured against what people decided.",
      also: 'init found no column that reads as an answer. Add "answer" to map.json (ratchet schema map shows its shape) with exposed "unknown" until the person has said otherwise.',
    });
  } else {
    const p = columns.get(a.from);
    const count = (v: string): number =>
      v === ""
        ? profile.rows - (p?.filled ?? profile.rows)
        : (p?.values?.find((x) => x.value === v)?.count ?? 0);
    const sorted = Object.entries(a.values);
    if (a.unsorted !== undefined && a.unsorted.length > 0) {
      counts.push({
        file: "map.json",
        path: "answer.unsorted",
        written: a.unsorted,
        ask: `What does each of these values of ${a.from} mean: yes, no, or not an answer to this decision at all?`,
        left: "ratchet ingest refuses the map, so no value is guessed into a label.",
        answers: {
          "answer.values": "it is an answer. Map it to true or false, and its rows get labels.",
          "answer.skip":
            "it is not an answer to this decision (escalated, duplicate, pending). Its cases stay in the file, unanswered, so the population stays whole.",
        },
        seen: a.unsorted.map((v) => ({ value: v, count: count(v) })),
        also:
          sorted.length > 0
            ? `Sorted already, because they plainly read as yes and no: ${sorted
                .map(([v, truth]) => `${JSON.stringify(v)} ${truth} (${count(v)})`)
                .join(", ")}. Check them against the question you write.`
            : "No value plainly reads as yes or no. If the decision has more than two answers, make the question a pick or a rate (ratchet schema gate) and map each value to an option or a level.",
      });
    }
    if (a.by !== undefined) {
      const who = columns.get(a.by.from);
      counts.push({
        file: "map.json",
        path: "answer.by.person",
        written: a.by.person,
        ask: `Which values of ${a.by.from} are people?`,
        left: "ratchet ingest refuses the map, because an empty list would count every row as decided by a rule or a bot and none would give an answer.",
        answers: {
          listed: "a person decided those rows, and they give answers.",
          "not listed":
            "a rule, a bot or a model decided them. Their cases stay and give no answer: a machine's ruling is a verdict, not the truth.",
          "delete answer.by":
            "every row was decided by a person, or the column is not who decided.",
        },
        ...(who?.values !== undefined
          ? { seen: who.values }
          : {
              also: `${a.by.from} holds ${who?.distinct ?? "many"} distinct values, too many to list here.`,
            }),
      });
    }
  }
  worth.push({
    file: "map.json",
    path: "selection.kind",
    written: map.selection.kind,
    ask: "Which cases does this file hold: every decision of some kind over a period, a random sample of them, or cases picked for a reason?",
    left: "no act bar is fitted on these rows and no grade reads them. Every figure stays a description of this file.",
    answers: {
      '"census"':
        "every decision of a population you can name, over a period. Name it in selection.population. Where the answers were also given unaided (answer.exposed false), the rows can fit an act bar and the sealed holdout can test it once.",
      '"random"': "a uniform random draw from such a population. It earns what a census earns.",
      '"targeted"':
        'chosen for a reason tied to content or outcome (escalations, disputes, hand-picked examples). It earns what "unknown" earns and says why: such rows find errors and never fit a bar.',
      '"unknown"':
        "nobody can say. Leave it. A census claimed and not held puts a number on cases the file does not contain.",
    },
  });
  if (a !== undefined) {
    worth.push({
      file: "map.json",
      path: "answer.exposed",
      written: a.exposed,
      ask: "Before answering, had the person seen a suggestion from a model, a rule or a score?",
      left: "every answer is a moment label, which is counted, never fitted on and read by no grade. A person shown a suggestion tends to agree with it.",
      answers: {
        false:
          "they decided unaided. Where the file is also a census or a random draw (selection.kind), the answers can fit an act bar and be graded.",
        true: "they saw a suggestion first. The answers stay moment labels. Say so when it is so: a gate measured against answers that echo a machine has measured the machine.",
        '"unknown"':
          "nobody can say. Leave it. The answers still show where the gate and people differ.",
      },
      also: `answer.route is "${a.route}": decided in the course of the work. Write "review" if a person reviewed the cases afterwards, and "inferred" or "outcome" if the column records what happened later; those are consequences and fit nothing.`,
    });
  }
  return [
    ...worth,
    ...counts,
    {
      file: "gate.json",
      path: "question.prompt",
      written: gate.question.prompt,
      ask: "What should the gate decide, as one yes-or-no question a careful colleague could answer from the evidence shown?",
      left: "ratchet validate reports it as an error, and no model is ever asked a placeholder.",
    },
  ];
}

/** The person's decisions, one line each, in the order they are made. */
export function decisions(built: Scaffold): string[] {
  const { gate } = built;
  return [
    `What the gate may do, and whether that can be undone. gate.json reversible is ${gate.reversible}, so the gate sends every case to review and asks a model nothing; make it true only if a wrong act can be put right afterwards.`,
    `What a wrong act costs against a needless review. That sets gate.json promise, the accuracy the gate must show on what it acts on (${gate.promise} now): the costlier a wrong act, the higher the promise and the more clean acts it takes to show it (${requiredActs(0.95)} in a row at 0.95, ${requiredActs(0.98)} at 0.98).`,
    "How the answers were given and which cases the file holds: the numbered items above, in map.json.",
    "Which evidence a model is shown and which limits the digests compare against: gate.json state.entries. Bands are cut where this file's values fall; put the policy's own limits there, and take out anything not known when the decision was faced.",
    "Each floor: the cases that go to a person whatever a model says. gate.json floors is empty. init writes none, because a floor is your rule and it can only add caution.",
  ];
}

const ROLE_LABEL: Readonly<Record<RoleProposal["role"], string>> = {
  id: "id",
  time: "decision time",
  group: "group",
  answer: "answer",
  "answer-time": "answer time",
  decider: "who decided",
  note: "decider's note",
  later: "recorded later",
  text: "input, free text",
  input: "input",
  none: "not used",
};

function render(r: InitReport): string {
  const types = new Map(r.profile.columns.map((c) => [c.column, c.type]));
  const lines = [
    `Read ${r.rows} rows and ${r.profile.columns.length} columns from ${r.export}.`,
    `Wrote ${WORKDIR_FILES.map}, ${WORKDIR_FILES.gate} and ${PROFILE_FILE} to ${r.dir}.`,
    "",
    "Proposed from the file alone, with no model. Each line is a guess and its reason: a wrong one costs an edit to map.json, so check them.",
    "",
    table(
      ["Column", "Proposed as", "Why"],
      r.proposals.roles.map((p) => [
        p.column,
        p.role === "input" ? `input, ${types.get(p.column)}` : ROLE_LABEL[p.role],
        p.reason,
      ]),
    ),
    ...r.proposals.notes.map((n) => `Note: ${n}`),
    "",
    "What a model would be shown for each case (gate.json state.entries):",
    "",
    table(
      ["Input", "Shown as", "How"],
      r.evidence.map((e) => [e.input, e.shown, e.how]),
    ),
    ...(r.evidence.some((e) => e.shown === "band" || e.shown === "days")
      ? [
          "",
          "Bands are cut where this file's values fall, and a day count has no window: neither is your policy's limit yet (decision 4 below).",
        ]
      : []),
    "",
    "Not guessed. Each of these decides what counts as an answer or what the answers are worth, and only someone who knows how the work was done can say. An agent asks; it does not fill them in.",
  ];
  for (const [i, item] of r.open.entries()) {
    const written =
      typeof item.written === "string" && item.written.startsWith(PLACEHOLDER)
        ? "a placeholder"
        : item.written === null
          ? "absent"
          : JSON.stringify(item.written);
    lines.push("", `${i + 1}. ${item.file} ${item.path} is ${written}`, `   Ask: ${item.ask}`);
    if (item.seen !== undefined) {
      lines.push(
        `   In the export: ${item.seen
          .map((v) => `${v.value === "" ? "(empty)" : JSON.stringify(v.value)} ${v.count}`)
          .join(", ")}.`,
      );
    }
    lines.push(`   Left as it is: ${item.left}`);
    for (const [answer, earns] of Object.entries(item.answers ?? {})) {
      lines.push(`   ${answer}: ${earns}`);
    }
    if (item.also !== undefined) lines.push(`   ${item.also}`);
  }
  lines.push("", "Yours to decide, in this order:");
  for (const [i, d] of r.decisions.entries()) lines.push(`${i + 1}. ${d}`);
  lines.push("", `Next: ${r.next}`);
  return `${lines.join("\n")}\n`;
}

const shell = (v: string): string => (/\s/.test(v) ? `"${v}"` : v);

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function run(p: Parsed): Promise<CommandResult> {
  const [path, ...extra] = p.positionals;
  if (path === undefined) throw new CliError("missing <export> path", "init");
  if (extra.length > 0) throw new CliError(`unexpected argument "${extra[0]}"`, "init");
  const dir = requiredString(p, "dir", "init");
  const format = exportFormat(path, p.values.get("format"));
  const task =
    p.values.get("task") ??
    (basename(path, extname(path))
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") ||
      "decision");
  if (
    task.trim() === "" ||
    /[\r\n\v\f\u0085\u2028\u2029]/.test(task) ||
    task.startsWith("adhoc:")
  ) {
    throw new CliError('--task must be one line and must not start with "adhoc:"', "init");
  }
  const files = {
    map: join(dir, WORKDIR_FILES.map),
    gate: join(dir, WORKDIR_FILES.gate),
    profile: join(dir, PROFILE_FILE),
  };
  const targets = Object.values(files);
  const same = (a: string, b: string): boolean =>
    process.platform === "win32"
      ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
      : resolve(a) === resolve(b);
  if (targets.some((t) => same(t, path))) {
    throw new CliError("the export is one of the files init would write", "init");
  }
  const force = p.booleans.has("force");
  if (!force) {
    const present: string[] = [];
    for (const t of targets) if (await exists(t)) present.push(basename(t));
    if (present.length > 0) {
      throw new CliError(
        `${present.join(", ")} already exist${present.length === 1 ? "s" : ""} in ${dir}. init would replace the edits made there; pass --force to overwrite, or use another --dir`,
        "init",
      );
    }
  }

  const exported = readExport(await readTextFile(path, "export", "init"), format);
  if (exported.rows.length === 0) throw new CliError("the export has no rows", "init");
  const profile = profileExport(exported);
  const proposals = proposeRoles(exported);
  const built = scaffold(profile, proposals, { task, source: basename(path) });
  // Never write a file the strict parsers would refuse: a scaffold that does not parse is a bug
  // here, and it must surface as one before a person edits around it.
  parseMapFile(built.map);
  parseGateFile(built.gate);

  const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
  try {
    // Resolved first: Bun 1.3 on Windows reports EEXIST for an existing directory named by a
    // path that starts with "..", where Node creates nothing and succeeds.
    await mkdir(resolve(dir), { recursive: true });
    const flag = force ? "w" : "wx";
    await writeFile(files.map, json(built.map), { flag });
    await writeFile(files.gate, json(built.gate), { flag });
    await writeFile(files.profile, json({ ...profile, export: basename(path), proposals }), {
      flag,
    });
  } catch {
    throw new CliError(`cannot write to ${dir}`, "init");
  }

  const report: InitReport = {
    export: path,
    format,
    rows: exported.rows.length,
    dir,
    task,
    files,
    profile,
    proposals,
    evidence: built.evidence,
    open: openItems(profile, built),
    decisions: decisions(built),
    next: `ratchet ingest ${shell(path)} --dir ${shell(dir)}${
      p.values.has("format") ? ` --format ${format}` : ""
    } --preview`,
  };
  return { exitCode: 0, output: p.booleans.has("json") ? json(report) : render(report) };
}

/** `ratchet init <export> --dir <dir>`: profile an export and scaffold its map and gate files. */
export async function init(argv: readonly string[]): Promise<CommandResult> {
  const result = await runCommand("init", async () => {
    const p = parseArgs(
      argv,
      { values: ["dir", "task", "format"], booleans: ["json", "force", "help"] },
      "init",
    );
    if (p.booleans.has("help")) return { exitCode: 0, output: INIT_USAGE };
    try {
      return await run(p);
    } catch (e) {
      if (e instanceof CaseError) throw new CliError(e.message, "init");
      throw e;
    }
  });
  if (result.exitCode === 2 && argv.includes("--json")) {
    return { exitCode: 2, output: `${JSON.stringify({ error: result.output.trim() })}\n` };
  }
  return result;
}
