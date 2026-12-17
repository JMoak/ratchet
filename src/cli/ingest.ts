/** Import decisions as append-only case events, with a separate file for the sealed groups. */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  type Case,
  CaseError,
  type CaseEvent,
  type CaseSnapshot,
  caseIdentity,
  caseKey,
  foldCases,
  parseCases,
  serializeCase,
} from "../cases/case.ts";
import { parseLock } from "../cases/lock.ts";
import { applyMap, type MapSummary, parseMapFile, rejectionTable } from "../cases/map.ts";
import { exportFormat, readExport } from "../cases/read.ts";
import {
  type ClaudeCodeSummary,
  defaultClaudeHome,
  describeClaudeCode,
  readClaudeCode,
} from "../cases/sources/claude-code.ts";
import { assignSplits, type SplitSummary } from "../cases/split.ts";
import { CliError, numberFlag, type Parsed, parseArgs } from "./args.ts";
import { type CommandResult, runCommand } from "./common.ts";
import {
  optionalWorkdirPath,
  readJsonFile,
  readTextFile,
  WORKDIR_FILES,
  workdirFlags,
  workdirPath,
} from "./workdir.ts";

export const INGEST_USAGE = `Usage: ratchet ingest <export> (--dir <dir> | --map <file> --cases <file> [--holdout <file>])
                      [--format csv|jsonl] [--holdout-share 0.3] [--preview] [--skip-invalid] [--json]
       ratchet ingest --source claude-code (--dir <dir> | --cases <file> [--holdout <file>])
                      [--home <dir>] [--project <text>] [--since <iso>] [--until <iso>]
                      [--no-subagents] [--limit <n>] [--holdout-share 0.3] [--preview] [--json]

Map a CSV or JSON Lines export to cases. The first import seals the most recent groups by
first decision time when at least 20 groups are dated. Subsequent imports append new events.
New cases from sealed groups stay sealed unless their decision time is at or after the
freeze in gate.lock.json. Without a lock, or without a decision time, they stay sealed.

  --dir <dir>          Use map.json, cases.jsonl and holdout.jsonl here.
  --map <file>         Read this map file.
  --cases <file>       Append development and later cases here.
  --holdout <file>     Append sealed cases here. Defaults to holdout.jsonl beside cases
                       when --dir is absent.
  --format csv|jsonl   Override the .csv, .jsonl or .ndjson extension.
  --holdout-share <n>  Fraction of dated groups to seal on first import, from 0 to below 1.
  --preview            Write nothing. Show up to three development cases.
  --skip-invalid       Keep only rows that parsed and report every rejection reason.
  --json               Print one JSON object.

With --source claude-code no export and no map are read: the cases are the tool calls in
Claude Code's transcripts, one per call, its group the session. Each is described as the agent
hook describes a prompted call: a scrubbed subject and digests computed in code, never tool
output or file contents. A person's recorded decision about a call is an answer. A classifier's,
a rule's, a mode's or a hook's ruling, an error and an interrupt are observations. A call
already in the case file is left as it was first read, so a later run adds the calls made since.

  --source claude-code  Read <home>/projects/<project>/<session>.jsonl and its subagents.
  --home <dir>          Claude Code's home. Default CLAUDE_CONFIG_DIR, else ~/.claude.
  --project <text>      Only projects whose directory name contains this, case ignored.
  --since <iso>         Only calls made at or after this instant.
  --until <iso>         Only calls made before this instant.
  --no-subagents        Leave out the calls subagents made.
  --limit <n>           Stop after n calls, in reading order. The population sentence says so.

Exit codes: 0 ok, 2 usage error or unreadable input.
`;

interface Destination {
  readonly path: string;
  readonly events: readonly CaseEvent[];
  readonly exists: boolean;
  readonly separator: string;
}

/** Only an absent lock means there was no freeze. Guessing on a damaged lock could
 * expose sealed history or divert prospective acts out of the planned sample. */
async function freezeBoundary(p: Parsed, cases: string): Promise<{ frozenAt?: string }> {
  const path = optionalWorkdirPath(p, "lock") ?? join(dirname(cases), WORKDIR_FILES.lock);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new CliError(`cannot read gate lock ${path}`, "ingest");
  }
  try {
    return { frozenAt: parseLock(text).frozenAt };
  } catch (e) {
    throw new CliError(
      `invalid gate lock ${path}: ${e instanceof Error ? e.message : String(e)}`,
      "ingest",
    );
  }
}

async function destination(path: string, sealed: boolean): Promise<Destination> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      return { path, events: [], exists: false, separator: "" };
    throw new CliError(`cannot read case file ${path}`, "ingest");
  }
  const events = parseCases(text);
  // Each file must stand alone. An orphan must never be "repaired" with a snapshot from
  // the other side, and a sealed snapshot must never be available through a dev preview.
  for (const c of foldCases(events)) {
    if ((c.snapshot.split === "holdout") !== sealed) {
      throw new CliError(
        `case file contains a snapshot on the wrong side of the split: ${path}`,
        "ingest",
      );
    }
  }
  return { path, events, exists: true, separator: text && !text.endsWith("\n") ? "\n" : "" };
}

async function append(file: Destination, lines: string[]) {
  if (!lines.length) return;
  try {
    await mkdir(resolve(dirname(file.path)), { recursive: true });
    await appendFile(file.path, `${file.separator}${lines.join("\n")}\n`, {
      flag: file.exists ? "a" : "ax",
    });
  } catch {
    throw new CliError(
      `cannot append to ${file.path}. Check both case files before retrying.`,
      "ingest",
    );
  }
}

interface IngestSummary extends MapSummary {
  readonly split: SplitSummary;
  readonly developmentEligible: number;
  readonly newEvents: number;
  readonly written: number;
  readonly preview?: readonly Case[];
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function splitLines({ split, developmentEligible }: IngestSummary, title: string): string[] {
  const lines = [];
  if (split.reason === "too few dated groups") {
    lines.push(
      `No holdout: ${plural(split.datedGroups, "dated group")}, fewer than the minimum of ${split.minGroups}.`,
    );
  } else if (split.reason === "existing split") {
    lines.push("Kept the existing split.");
  } else if (split.reason === "disabled") lines.push("No holdout at this share.");
  const late =
    split.reason === "existing split"
      ? ` ${plural(split.lateSealed, "new case")} joined the holdout from previously sealed groups.`
      : "";
  lines.push(
    `${title}: ${split.dev} development (${plural(developmentEligible, "eligible answer")}), ${split.holdout} sealed in ${plural(split.holdoutGroups, "group")}, ${split.unsplit} unsplit.${late}`,
  );
  return lines;
}

function render(s: IngestSummary, next: string): string {
  const counts = (r: Readonly<Record<string, number>>) =>
    Object.entries(r)
      .filter(([, n]) => n)
      .map(([k, n]) => `${n} ${k}`)
      .join(", ") || "none";
  const { unanswered, selection } = s;
  const lines = [
    `Import: ${plural(s.cases, "case")} in ${plural(s.groups, "group")}, ${plural(s.eligible, "answer")} a fit can read by provenance (all answers by class: ${counts(s.byClass)}), accuracy not yet established.`,
    `${plural(s.rows, "row")} read, ${plural(s.duplicates, "duplicate")}, ${plural(s.undated, "undated case")}` +
      (s.earliest ? `, decisions from ${s.earliest} to ${s.latest}.` : "."),
    `Selection: ${selection.kind}${selection.population ? ` (${selection.population})` : ""}. Answers by route: ${counts(s.byRoute)}.`,
    `Unanswered: ${s.cases - s.answers} (${unanswered.skipped} skipped, ${plural(unanswered.machine, "machine decision")}, ${unanswered.noAnswer} without an answer mapping). Rejected: ${s.rejected}.`,
  ];
  if (s.parsedOnly) {
    lines.push(
      rejectionTable(s.problems),
      "With --skip-invalid this file is now a census of the rows that parsed.",
    );
  }
  if (s.assumedUtc)
    lines.push(`Assumed UTC for ${plural(s.assumedUtc, "date-time")} without a zone.`);
  if (selection.kind === "unknown" || selection.kind === "targeted") {
    lines.push(
      `Selection is ${selection.kind}. No bar will be fitted on these rows. Declare selection.kind as census or random only for a complete population or a uniform draw.`,
    );
  }
  if (s.byClass.moment) {
    lines.push(
      "Moment answers are counted and never fitted on. Declare answer.exposed as false only if the person saw no suggestion.",
    );
  }
  lines.push(...splitLines(s, "Split"));
  if (s.preview) {
    lines.push(`Preview: ${plural(s.newEvents, "new event")}. Nothing written. Development cases:`);
    for (const c of s.preview)
      lines.push(...[c.snapshot, ...c.answers, ...c.observations].map(serializeCase));
  } else lines.push(`Appended ${plural(s.written, "new event")}.`);
  lines.push(`Next: ${next}`);
  return `${lines.join("\n")}\n`;
}

function nextCommand(p: Parsed, path: string, cases: string) {
  const quote = (v: string) => (/\s/.test(v) ? `"${v}"` : v);
  if (p.booleans.has("preview")) {
    const args = ["ratchet ingest", quote(path)];
    for (const [k, v] of p.values) args.push(`--${k}`, quote(v));
    if (p.booleans.has("skip-invalid")) args.push("--skip-invalid");
    return args.join(" ");
  }
  const dir = p.values.get("dir");
  return dir === undefined
    ? `ratchet validate --gate <gate.json> --cases ${quote(cases)}`
    : p.values.has("cases")
      ? `ratchet validate --gate ${quote(join(dir, WORKDIR_FILES.gate))} --cases ${quote(cases)}`
      : `ratchet validate --dir ${quote(dir)}`;
}

async function run(p: Parsed): Promise<CommandResult> {
  const [path, ...extra] = p.positionals;
  if (!path) throw new CliError("missing <export> path", "ingest");
  if (extra.length) throw new CliError(`unexpected argument "${extra[0]}"`, "ingest");
  const format = exportFormat(path, p.values.get("format"));
  const share = numberFlag(p, "holdout-share", { min: 0, max: 1 }, "ingest");
  const mapPath = workdirPath(p, "map", "ingest");
  const cases = workdirPath(p, "cases", "ingest");
  const holdout = optionalWorkdirPath(p, "holdout") ?? join(dirname(cases), WORKDIR_FILES.holdout);
  const paths = [path, mapPath, cases, holdout].map((s) =>
    process.platform === "win32" ? resolve(s).toLowerCase() : resolve(s),
  );
  if (new Set(paths).size !== paths.length) {
    throw new CliError("export, map, cases and holdout must be different files", "ingest");
  }
  const map = parseMapFile(await readJsonFile(mapPath, "map", "ingest"));
  const table = readExport(await readTextFile(path, "export", "ingest"), format);
  const mapped = applyMap(table, map, { skipInvalid: p.booleans.has("skip-invalid") });
  const dev = await destination(cases, false);
  const sealed = await destination(holdout, true);
  if (!dev.exists && sealed.events.length) {
    throw new CliError("holdout already exists without its cases file. Check the paths.", "ingest");
  }
  const existing = [...dev.events, ...sealed.events];
  const assigned = assignSplits(mapped.events, {
    ...(await freezeBoundary(p, cases)),
    ...(share !== undefined ? { holdoutShare: share } : {}),
    ...(dev.exists ? { existing } : {}),
  });
  const seen = new Set(existing.map(caseIdentity));
  const main: string[] = [];
  const held: string[] = [];
  const preview = p.booleans.has("preview");
  const sample: Case[] = [];
  let developmentEligible = 0;
  for (const c of foldCases(assigned.events)) {
    if (c.snapshot.split === "dev") {
      if (preview && sample.length < 3) sample.push(c);
      // One map has just one route and exposure, so all of its answers share a class.
      if (mapped.summary.eligible) developmentEligible += c.answers.length;
    }
    const out = c.snapshot.split === "holdout" ? held : main;
    for (const e of [c.snapshot, ...c.answers, ...c.observations]) {
      if (!seen.has(caseIdentity(e))) out.push(serializeCase(e));
    }
  }
  if (!preview) {
    // On a first import, the presence of cases.jsonl fixes the split. Seal first so that
    // a failed write cannot turn the whole holdout into unsplit cases on the next attempt.
    await append(sealed, held);
    await append(dev, main);
  }
  const newEvents = main.length + held.length;
  const summary: IngestSummary = {
    ...mapped.summary,
    split: assigned.summary,
    developmentEligible,
    newEvents,
    written: preview ? 0 : newEvents,
    ...(preview ? { preview: sample } : {}),
  };
  return {
    exitCode: 0,
    output: p.booleans.has("json")
      ? `${JSON.stringify(summary)}\n`
      : render(summary, nextCommand(p, path, cases)),
  };
}

/** What `--source claude-code` adds to the summary a file import prints. */
interface SourceSummary extends IngestSummary {
  readonly source: "claude-code";
  readonly transcripts: ClaudeCodeSummary;
  /** Calls read that the case files already hold. They are left as first read. */
  readonly alreadyIngested: number;
  /** Of those, calls whose time, session or inputs read differently now. */
  readonly changed: number;
}

function renderSource(s: SourceSummary, next: string): string {
  const { split } = s;
  const fresh = split.dev + split.holdout + split.unsplit;
  const lines = [
    ...describeClaudeCode(s.transcripts),
    `Import: ${plural(s.cases, "case")} in ${plural(s.groups, "group")} (a group is a session), ${plural(s.eligible, "answer")} a fit can read by provenance, accuracy not yet established.`,
    `Selection: ${s.selection.kind}${s.selection.population ? ` (${s.selection.population})` : ""}.`,
  ];
  if (s.alreadyIngested) {
    lines.push(
      `Already in the case file: ${plural(s.alreadyIngested, "call")}, left as first read` +
        (s.changed
          ? ` (${s.changed} read differently now: the subject rules, the placement or the transcript changed since).`
          : "."),
    );
  }
  lines.push(...splitLines(s, `Split of ${plural(fresh, "new case")}`));
  if (s.preview) {
    lines.push(`Preview: ${plural(s.newEvents, "new event")}. Nothing written. New cases:`);
    for (const c of s.preview)
      lines.push(...[c.snapshot, ...c.answers, ...c.observations].map(serializeCase));
  } else lines.push(`Appended ${plural(s.written, "new event")}.`);
  lines.push(`Next: ${next}`);
  return `${lines.join("\n")}\n`;
}

/** Flags that only mean something with `--source`. */
const SOURCE_VALUES = ["home", "project", "since", "until", "limit"] as const;
const SOURCE_BOOLEANS = ["no-subagents"] as const;

function nextSource(p: Parsed, cases: string): string {
  const quote = (v: string) => (/\s/.test(v) ? `"${v}"` : v);
  if (p.booleans.has("preview")) {
    const args = ["ratchet ingest"];
    for (const [k, v] of p.values) args.push(`--${k}`, quote(v));
    if (p.booleans.has("no-subagents")) args.push("--no-subagents");
    return args.join(" ");
  }
  const dir = p.values.get("dir");
  return dir === undefined
    ? `ratchet validate --gate <gate.json> --cases ${quote(cases)}`
    : p.values.has("cases")
      ? `ratchet validate --gate ${quote(join(dir, WORKDIR_FILES.gate))} --cases ${quote(cases)}`
      : `ratchet validate --dir ${quote(dir)}`;
}

/** Two snapshots describe the same evidence: time, session and inputs, whatever the selection. */
function sameEvidence(a: CaseSnapshot, b: CaseSnapshot): boolean {
  const bare = (s: CaseSnapshot) => caseIdentity({ ...s, selection: { kind: "census" } });
  return bare(a) === bare(b);
}

interface CaseEvents {
  readonly snapshot: CaseSnapshot;
  /** The case's answers and observations, in the order the reader gave them. */
  readonly rest: CaseEvent[];
}

/** A source's events one case at a time: each snapshot, then what follows it for the same case. */
function* byCase(events: readonly CaseEvent[]): Generator<CaseEvents> {
  let current: CaseEvents | undefined;
  for (const e of events) {
    if (e.kind === "snapshot") {
      if (current !== undefined) yield current;
      current = { snapshot: e, rest: [] };
    } else if (current?.snapshot.task === e.task && current.snapshot.id === e.id) {
      current.rest.push(e);
    } else throw new Error(`${e.kind} for ${e.task}/${e.id} does not follow its snapshot`);
  }
  if (current !== undefined) yield current;
}

/**
 * Transcripts hold a hundred thousand calls where an export holds thousands, so their lines are
 * appended a batch at a time and never joined into one string. A batch ends between cases: a
 * write cut short leaves whole cases behind, which the next run finds and leaves alone.
 */
const BATCH_LINES = 20_000;

async function appendCases(
  file: Destination,
  cases: Iterable<CaseEvents>,
  write: boolean,
): Promise<number> {
  let target = file;
  let batch: string[] = [];
  let lines = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    await append(target, batch);
    target = { ...target, exists: true, separator: "" };
    batch = [];
  };
  for (const c of cases) {
    lines += 1 + c.rest.length;
    if (!write) continue;
    batch.push(serializeCase(c.snapshot));
    for (const e of c.rest) batch.push(serializeCase(e));
    if (batch.length >= BATCH_LINES) await flush();
  }
  await flush();
  return lines;
}

/**
 * Transcripts go through the path an export does: the same destinations, the same split, the
 * same appends, sealed file first. De-duplication is by case, which is the identity rule and a
 * little more. A call the case files already hold is left as it was first read: it was complete
 * when it was ingested (a call is a case only once its result is recorded), and reading it again
 * can only differ because the subject rules, the placement or the population sentence moved on,
 * which is the second snapshot the case contract refuses. Such calls are counted, never
 * rewritten, so a run a week later appends the week's calls and nothing else.
 */
async function runSource(p: Parsed): Promise<CommandResult> {
  const source = p.values.get("source");
  if (source !== "claude-code") {
    throw new CliError(`unknown --source "${source}". Known: claude-code`, "ingest");
  }
  const [extra] = p.positionals;
  if (extra !== undefined) {
    throw new CliError(
      `unexpected argument "${extra}": --source claude-code reads transcripts, not an export`,
      "ingest",
    );
  }
  for (const flag of ["map", "format"]) {
    if (p.values.has(flag)) {
      throw new CliError(`--${flag} does not apply with --source claude-code`, "ingest");
    }
  }
  if (p.booleans.has("skip-invalid")) {
    throw new CliError("--skip-invalid does not apply with --source claude-code", "ingest");
  }
  const share = numberFlag(p, "holdout-share", { min: 0, max: 1 }, "ingest");
  const limit = numberFlag(p, "limit", { min: 1, integer: true }, "ingest");
  const cases = workdirPath(p, "cases", "ingest");
  const holdout = optionalWorkdirPath(p, "holdout") ?? join(dirname(cases), WORKDIR_FILES.holdout);
  const [a, b] = [cases, holdout].map((s) =>
    process.platform === "win32" ? resolve(s).toLowerCase() : resolve(s),
  );
  if (a === b) throw new CliError("cases and holdout must be different files", "ingest");
  // The case files first: a wrong path should fail at once, not after a long read.
  const dev = await destination(cases, false);
  const sealed = await destination(holdout, true);
  if (!dev.exists && sealed.events.length) {
    throw new CliError("holdout already exists without its cases file. Check the paths.", "ingest");
  }
  const project = p.values.get("project");
  const since = p.values.get("since");
  const until = p.values.get("until");
  const read = await readClaudeCode({
    home: p.values.get("home") ?? defaultClaudeHome(),
    ...(project !== undefined ? { project } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    subagents: !p.booleans.has("no-subagents"),
    ...(limit !== undefined ? { limit } : {}),
  });
  const existing = [...dev.events, ...sealed.events];
  const held = new Map<string, CaseSnapshot>();
  for (const e of existing) if (e.kind === "snapshot") held.set(caseKey(e.task, e.id), e);
  const fresh: CaseEvent[] = [];
  let alreadyIngested = 0;
  let changed = 0;
  for (const c of byCase(read.events)) {
    const prior = held.get(caseKey(c.snapshot.task, c.snapshot.id));
    if (prior === undefined) fresh.push(c.snapshot, ...c.rest);
    else {
      alreadyIngested++;
      if (!sameEvidence(prior, c.snapshot)) changed++;
    }
  }
  const assigned = assignSplits(fresh, {
    ...(await freezeBoundary(p, cases)),
    ...(share !== undefined ? { holdoutShare: share } : {}),
    ...(dev.exists ? { existing } : {}),
  });
  const preview = p.booleans.has("preview");
  const sample: Case[] = [];
  let developmentEligible = 0;
  for (const { snapshot, rest } of byCase(assigned.events)) {
    const answers = rest.filter((e) => e.kind === "answer");
    // Every answer this source writes is a person's, given without a suggestion.
    if (snapshot.split === "dev") developmentEligible += answers.length;
    // A sealed case is never shown, in a preview or anywhere else, before a freeze.
    if (preview && snapshot.split !== "holdout" && sample.length < 3) {
      const observations = rest.filter((e) => e.kind === "observation");
      sample.push({ task: snapshot.task, id: snapshot.id, snapshot, answers, observations });
    }
  }
  function* side(sealedSide: boolean): Generator<CaseEvents> {
    for (const c of byCase(assigned.events)) {
      if ((c.snapshot.split === "holdout") === sealedSide) yield c;
    }
  }
  // Seal first, as a file import does: a failed write must not unseal the holdout.
  const sealedLines = await appendCases(sealed, side(true), !preview);
  const newEvents = sealedLines + (await appendCases(dev, side(false), !preview));
  const summary: SourceSummary = {
    source: "claude-code",
    ...read.imported,
    transcripts: read.summary,
    alreadyIngested,
    changed,
    split: assigned.summary,
    developmentEligible,
    newEvents,
    written: preview ? 0 : newEvents,
    ...(preview ? { preview: sample } : {}),
  };
  return {
    exitCode: 0,
    output: p.booleans.has("json")
      ? `${JSON.stringify(summary)}\n`
      : renderSource(summary, nextSource(p, cases)),
  };
}

export async function ingest(argv: readonly string[]): Promise<CommandResult> {
  const result = await runCommand("ingest", async () => {
    const p = parseArgs(
      argv,
      {
        values: [
          ...workdirFlags("map", "cases", "holdout"),
          "format",
          "holdout-share",
          "source",
          ...SOURCE_VALUES,
        ],
        booleans: ["preview", "skip-invalid", "json", "help", ...SOURCE_BOOLEANS],
      },
      "ingest",
    );
    if (p.booleans.has("help")) return { exitCode: 0, output: INGEST_USAGE };
    try {
      if (p.values.has("source")) return await runSource(p);
      const stray =
        SOURCE_VALUES.find((f) => p.values.has(f)) ??
        SOURCE_BOOLEANS.find((f) => p.booleans.has(f));
      if (stray !== undefined)
        throw new CliError(`--${stray} needs --source claude-code`, "ingest");
      return await run(p);
    } catch (e) {
      if (e instanceof CaseError) throw new CliError(e.message, "ingest");
      throw e;
    }
  });
  if (result.exitCode === 2 && argv.includes("--json")) {
    return { exitCode: 2, output: `${JSON.stringify({ error: result.output.trim() })}\n` };
  }
  return result;
}
