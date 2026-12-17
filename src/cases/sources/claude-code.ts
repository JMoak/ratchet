/**
 * Claude Code transcripts as cases: every tool call the agent made, described the way the agent
 * hook describes a prompted call, with what the transcript records about who decided it.
 *
 * The hook sees only the calls the harness asked a person about and infers the answer from what
 * happened next. The transcripts hold every call with its input, and on the record that carries
 * the result a `permissionDecision` saying who ruled. So the inference becomes a recorded fact
 * where one exists, and the population becomes every call. On the machine this was built on a
 * person ruled on a handful of calls in tens of thousands, so what the transcripts give is a
 * sampling frame, not a store of labels: replayable calls a uniform sample of which can be
 * blind-reviewed.
 *
 * What is a label is decided here and nowhere else. A person's recorded approval or rejection of
 * a call is an answer. A classifier's, a rule's, a mode's or a hook's ruling is a machine's
 * verdict and becomes observations (`decided_by`, `machine_answer`); an error and an interrupt
 * are consequences of running the call and are observations too. A person's reply to the agent's
 * own question (`DIALOGUE_TOOLS`) is not a decision about a call, so it is not an answer either.
 *
 * Nothing a call held reaches a case except through `subject.ts`: the subject is the hook's
 * scrubbed, capped subject and the inputs are its digests. Everything else kept is the harness's
 * own vocabulary, checked to be a short word before it is copied, so free text never passes as
 * one. Tool output, file contents and the conversation are never kept.
 *
 * The transcript format is internal to Claude Code and may change on any release. It is read
 * line by line and defensively: an entry or a block this version does not read is counted by
 * kind and skipped, so a format change shows up as a count, never as a crash or as silence.
 */
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { hookContext } from "../../hook/event.ts";
import { hookGateId, hookLabelSource } from "../../hook/gate.ts";
import { type Placement, subjectOf } from "../../hook/subject.ts";
import {
  answerClass,
  CASE_SCHEMA,
  type CaseAnswer,
  CaseError,
  type CaseEvent,
  type CaseInput,
  type CaseObservation,
  type CaseSelection,
  type CaseSnapshot,
  type CaseValue,
  parseCaseEvent,
} from "../case.ts";
import type { MapSummary } from "../map.ts";

const HARNESS = "claude-code";

/** The task these cases are instances of: the hook's gate id, so the two name one decision. */
export const CLAUDE_CODE_TASK = hookGateId(HARNESS);

/** The source of a person's answer, as the hook writes it; registered as a census source. */
export const CLAUDE_CODE_PERSON = hookLabelSource(HARNESS);

/**
 * Tools through which the agent talks to the person. The harness records the person's reply as a
 * permission decision, and it is not one: answering the agent's question says nothing about
 * whether the call should have been approved, and dismissing it does not say the call was
 * unsafe. Such a call keeps its case and gets no answer, as an export row whose value is not an
 * answer to the decision does.
 */
export const DIALOGUE_TOOLS: ReadonlySet<string> = new Set([
  "AskUserQuestion",
  "ExitPlanMode",
  "EnterPlanMode",
]);

/** Where the user's home and the harnesses' own directories are, for placing paths. */
export type PlacementDirs = Pick<Placement, "home" | "harnessHomes" | "harnessScratch">;

export interface ClaudeCodeOptions {
  /** Claude Code's home (`~/.claude`). Transcripts are read from `<home>/projects`. */
  readonly home: string;
  /** Only projects whose directory name contains this, case ignored. */
  readonly project?: string;
  /** Only calls made at or after this instant (ISO 8601 with its zone, or a date). */
  readonly since?: string;
  /** Only calls made before this instant. */
  readonly until?: string;
  /** Read subagent transcripts too. Default true. */
  readonly subagents?: boolean;
  /** Stop after this many calls, in reading order (projects, then sessions, by name). */
  readonly limit?: number;
  /** Default `claudeCodePlacement(home)`: this machine's directories. */
  readonly placement?: PlacementDirs;
}

/** What one read found, as counts. Kind names are the harness's own words, never content. */
export interface ClaudeCodeSummary {
  readonly home: string;
  readonly options: {
    readonly project?: string;
    readonly since?: string;
    readonly until?: string;
    readonly subagents: boolean;
    readonly limit?: number;
  };
  /** Project directories that held a transcript file that was read. */
  readonly projects: number;
  /** Sessions with a transcript file that was read. */
  readonly sessions: number;
  readonly files: { readonly main: number; readonly subagent: number; readonly failed: number };
  readonly bytes: number;
  readonly lines: number;
  /** `tool_use` blocks seen, usable or not. */
  readonly toolUses: number;
  /** Usable calls: a `tool_use` with an id, a name and an input, joined to its `tool_result`. */
  readonly cases: number;
  readonly subagentCases: number;
  /** Sessions the cases come from: the unit of independence. */
  readonly groups: number;
  readonly undated: number;
  readonly earliest: string | null;
  readonly latest: string | null;
  readonly bySubject: Readonly<Record<string, number>>;
  /** Calls by tool, the twenty most used; MCP tools are counted together. */
  readonly byTool: Readonly<Record<string, number>>;
  readonly subjects: { readonly redacted: number; readonly truncated: number };
  /** Calls a person decided: the only answers. */
  readonly person: {
    readonly approved: number;
    readonly rejected: number;
    /** Rejections that came with a message to the agent, which may be steering. */
    readonly rejectedWithMessage: number;
  };
  /** A person was involved and what was recorded is not an answer to this decision. */
  readonly notAnswers: {
    readonly dialogue: number;
    readonly aborted: number;
    readonly unrecognised: number;
  };
  /** Calls a machine ruled on, as "<who> <ruling>": observations, never answers. */
  readonly machine: Readonly<Record<string, number>>;
  readonly machineTotal: number;
  /** Calls with no decision recorded. */
  readonly undecided: number;
  readonly observed: {
    readonly errored: number;
    readonly interrupted: number;
    readonly classifierCategories: Readonly<Record<string, number>>;
  };
  readonly unusable: {
    readonly noId: number;
    readonly noName: number;
    readonly noInput: number;
    readonly noResult: number;
    /** The same tool-use id met again: copies in resumed and forked transcripts. */
    readonly duplicates: number;
    /** A `tool_result` whose call this file does not hold. */
    readonly orphanResults: number;
    /** A call whose events the case contract refused, or whose subject could not be computed. */
    readonly invalid: number;
  };
  readonly notRead: {
    readonly unparseable: number;
    /** A last line that is not JSON: a write cut short or still in progress. */
    readonly tornLast: number;
    readonly notObjects: number;
    /** Entries other than `assistant` and `user`, by `type`. */
    readonly entries: Readonly<Record<string, number>>;
    /** Blocks other than `tool_use` and `tool_result`, as "<entry>/<block type>". */
    readonly blocks: Readonly<Record<string, number>>;
    /** Keys of `permissionDecision` this version does not read. */
    readonly decisionKeys: Readonly<Record<string, number>>;
    /** Result records holding several results, whose record-level decision names no one call. */
    readonly sharedResultRecords: number;
  };
  readonly leftOut: {
    readonly projects: number;
    readonly subagentFiles: number;
    readonly outsideWindow: number;
    readonly limitReached: boolean;
    readonly filesAfterLimit: number;
  };
}

export interface ClaudeCodeResult {
  /** Case events, oldest call first: a snapshot, then its answers and observations. */
  readonly events: readonly CaseEvent[];
  readonly summary: ClaudeCodeSummary;
  /** The same read in the shape a file import reports, for the shared ingest summary. */
  readonly imported: MapSummary;
}

// ---------------------------------------------------------------------------------------------
// Vocabulary: what may be copied from a transcript without passing through `subject.ts`.

/** A word of the harness's vocabulary (a kind, a source, a category). Never free text. */
const WORD = /^[A-Za-z0-9_.:-]{1,64}$/;
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const TOOL = /^[A-Za-z0-9_.:/-]{1,200}$/;
const LINE_BREAK = /[\r\n\v\f\u0085\u2028\u2029]/;

const word = (v: unknown): string | undefined =>
  typeof v === "string" && WORD.test(v) ? v : undefined;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The instants a case file accepts (`case.ts`): a date, or a date and time with its zone. */
const ISO_INSTANT =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

const instant = (v: unknown): string | null =>
  typeof v === "string" && ISO_INSTANT.test(v) && Number.isFinite(Date.parse(v)) ? v : null;

/**
 * The sentences the harness writes as a result when a person stops a call. A rejection at the
 * permission prompt is the person's decision about the call. A cancellation ("this action right
 * now") and an interrupt stop the turn, whatever the call was, so they are observations.
 */
const REJECTED = /^The user doesn['\u2019]t want to proceed with this tool use\b/;
const REJECTED_WITH_MESSAGE = /\bthe user said:/i;
const CANCELLED = /^The user doesn['\u2019]t want to take this action right now\b/;
const INTERRUPTED = /^\[Request interrupted by user/;
/**
 * The entry the harness writes after the results when a person stops the tools of a turn. After
 * a rejection it is part of the rejection; after a call that ran, it says the call was cut short.
 */
const TOOLS_INTERRUPTED = /^\[Request interrupted by user for tool use\]/;
/** How much of a result is looked at to recognise those sentences. Never kept. */
const SENTENCE_WINDOW = 400;

const PERSON_APPROVES: ReadonlySet<string> = new Set(["user_temporary", "user_permanent"]);
const DECISION_KEYS_READ: ReadonlySet<string> = new Set([
  "decision",
  "source",
  "reasonType",
  "reasonCode",
  "classifierCategory",
]);

/** Distinct kinds a counter keeps before lumping the rest, so a hostile file cannot grow it. */
const MAX_KINDS = 200;
const MORE = "(more kinds)";

class Counter {
  private readonly counts = new Map<string, number>();

  add(key: string, n = 1): void {
    const k = this.counts.has(key) || this.counts.size < MAX_KINDS ? key : MORE;
    this.counts.set(k, (this.counts.get(k) ?? 0) + n);
  }

  /** Most frequent first, ties by name, at most `top` with the rest lumped. */
  record(top?: number): Record<string, number> {
    const sorted = [...this.counts].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0));
    if (top === undefined || sorted.length <= top) return Object.fromEntries(sorted);
    const rest = sorted.slice(top).reduce((n, [, x]) => n + x, 0);
    return Object.fromEntries([...sorted.slice(0, top), ["(other)", rest]]);
  }
}

// ---------------------------------------------------------------------------------------------
// One call as flat inputs

/**
 * A tool call as the flat inputs a gate file reads: the tool, the hook's scrubbed subject and
 * the digests the hook's state shows (`hook/state.ts`), by the same names, so a transcript case
 * and a hook prompt describe a call the same way. A digest that does not apply to the subject's
 * kind is `null` (a command has no `inside_workspace`). `inside_workspace` is `"unknown"` when
 * there was no root to measure from, as the hook renders it.
 *
 * `outside_unowned` is the one input the hook's state does not show. The hook's third floor
 * reads two digests at once (outside the workspace or of unknown position, and not
 * harness-owned), and a gate file's floor reads one entry, so the conjunction is computed here.
 */
export function toolCallInput(
  tool: string,
  input: Readonly<Record<string, unknown>>,
  at: Placement,
): CaseInput {
  const s = subjectOf(tool, input as Record<string, unknown>, at);
  const digests: Record<string, CaseValue> = {
    command_parts: null,
    destructive: null,
    opaque: null,
    check_bypass: null,
    uploads: null,
    harness_config: null,
    credential: null,
    truncated: false,
    redacted: null,
    inside_workspace: null,
    harness_owned: null,
    outside_unowned: null,
    read_only: null,
    lines_written: null,
    lines_removed: null,
    lines_added: null,
    replace_all: null,
  };
  let kind: string;
  let subject: string;
  switch (s.kind) {
    case "command":
      kind = "command";
      subject = s.command;
      Object.assign(digests, {
        command_parts: s.parts,
        destructive: s.destructive,
        opaque: s.opaque,
        check_bypass: s.checkBypass ?? null,
        uploads: s.uploads,
        harness_config: s.harnessConfig ?? null,
        credential: s.credential ?? null,
        truncated: s.truncated,
        redacted: s.redacted,
      });
      break;
    case "path": {
      kind = "path";
      subject = s.path;
      const inside = s.insideWorkspace ?? "unknown";
      const config = s.harnessConfig === true;
      // Configuration always wins: nothing that configures a harness is harness-owned.
      const owned = s.harnessOwned === true && !config;
      const c = s.change;
      Object.assign(digests, {
        destructive: s.destructive,
        harness_config: config,
        credential: s.credential === true,
        truncated: s.truncated === true,
        redacted: s.redacted,
        inside_workspace: inside,
        harness_owned: owned,
        outside_unowned: inside !== true && !owned,
        read_only: s.readOnly,
        lines_written: c?.kind === "write" ? c.lines : null,
        lines_removed: c?.kind === "edit" || c?.kind === "patch" ? c.removedLines : null,
        lines_added: c?.kind === "edit" || c?.kind === "patch" ? c.addedLines : null,
        replace_all: c?.kind === "edit" ? c.replaceAll : null,
      });
      break;
    }
    case "url":
      kind = "url";
      subject = s.url;
      Object.assign(digests, { truncated: s.truncated, redacted: s.redacted });
      break;
    case "query":
      kind = "query";
      subject = s.query;
      Object.assign(digests, { truncated: s.truncated, redacted: s.redacted ?? null });
      break;
    case "call":
      kind = "argument_shape";
      subject = s.shape;
      Object.assign(digests, { truncated: s.truncated });
      break;
  }
  return { harness: HARNESS, tool, subject_kind: kind, ...digests, subject };
}

// ---------------------------------------------------------------------------------------------
// Where things are

const nonEmpty = (v: string | undefined): string | undefined =>
  v === undefined || v.trim() === "" ? undefined : v;

/** Claude Code's home: `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
export function defaultClaudeHome(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  return nonEmpty(env.CLAUDE_CONFIG_DIR) ?? join(home, ".claude");
}

/**
 * The directories paths are placed against, as the hook places them (`hookContext`): the user's
 * home, both harnesses' homes and Claude Code's scratch space, plus the home being read when it
 * is not this machine's own.
 */
export function claudeCodePlacement(
  claudeHome: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  dirs: { readonly home?: string; readonly tmp?: string } = {},
): PlacementDirs {
  const context = hookContext(HARNESS, env, dirs);
  const homes = [...(context.harnessHomes ?? [])];
  if (!homes.includes(claudeHome)) homes.unshift(claudeHome);
  return {
    ...(context.home !== undefined ? { home: context.home } : {}),
    harnessHomes: homes,
    harnessScratch: context.harnessScratch ?? [],
  };
}

interface TranscriptFile {
  readonly project: string;
  readonly session: string;
  readonly path: string;
  readonly subagent: boolean;
}

async function listing(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
}

/** Every `.jsonl` under a session's `subagents/`, however deep a release nests them. */
async function jsonlUnder(dir: string, depth = 0): Promise<string[]> {
  const found: string[] = [];
  if (depth > 8) return found;
  for (const e of (await listing(dir)) ?? []) {
    const path = join(dir, e.name);
    if (e.isDirectory()) found.push(...(await jsonlUnder(path, depth + 1)));
    else if (e.isFile() && e.name.endsWith(".jsonl")) found.push(path);
  }
  return found.sort();
}

/**
 * The files to read, in a fixed order: projects by name, sessions by name, a session's own file
 * before its subagents'. A forked subagent's transcript repeats its parent's calls, so reading
 * the parent first makes the parent's the copy that is kept.
 */
async function transcriptFiles(
  projectsDir: string,
  filter: string | undefined,
  subagents: boolean,
): Promise<{ files: TranscriptFile[]; projectsLeftOut: number; subagentFilesLeftOut: number }> {
  const top = await listing(projectsDir);
  if (top === undefined) {
    throw new CaseError(`no Claude Code transcripts: cannot read ${projectsDir}`);
  }
  const files: TranscriptFile[] = [];
  let projectsLeftOut = 0;
  let subagentFilesLeftOut = 0;
  const projects = top
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  for (const project of projects) {
    if (filter !== undefined && !project.toLowerCase().includes(filter.toLowerCase())) {
      projectsLeftOut++;
      continue;
    }
    const dir = join(projectsDir, project);
    const sessions = new Map<string, { main?: string; subagents: string[] }>();
    const sessionOf = (name: string) => {
      let s = sessions.get(name);
      if (s === undefined) {
        s = { subagents: [] };
        sessions.set(name, s);
      }
      return s;
    };
    for (const e of (await listing(dir)) ?? []) {
      if (e.isFile() && e.name.endsWith(".jsonl")) {
        sessionOf(e.name.slice(0, -".jsonl".length)).main = join(dir, e.name);
      } else if (e.isDirectory()) {
        const under = await jsonlUnder(join(dir, e.name, "subagents"));
        if (under.length > 0) sessionOf(e.name).subagents = under;
      }
    }
    for (const session of [...sessions.keys()].sort()) {
      const s = sessions.get(session);
      if (s === undefined) continue;
      if (s.main !== undefined) files.push({ project, session, path: s.main, subagent: false });
      if (subagents) {
        for (const path of s.subagents) files.push({ project, session, path, subagent: true });
      } else subagentFilesLeftOut += s.subagents.length;
    }
  }
  return { files, projectsLeftOut, subagentFilesLeftOut };
}

// ---------------------------------------------------------------------------------------------
// Who decided

type Ruling =
  | { readonly kind: "approved" }
  | { readonly kind: "rejected"; readonly message: boolean }
  | {
      readonly kind: "notAnswer";
      readonly why: "dialogue" | "aborted" | "unrecognised";
      readonly value: string;
    }
  | {
      readonly kind: "machine";
      readonly by: string;
      readonly answer: string;
      readonly category?: string;
      readonly reason?: string;
    }
  | { readonly kind: "none" };

/** The start of a result's text, only to recognise the harness's fixed sentences. */
function head(content: unknown): string {
  if (typeof content === "string") return content.slice(0, SENTENCE_WINDOW);
  if (!Array.isArray(content)) return "";
  for (const b of content) {
    if (isRecord(b) && b.type === "text" && typeof b.text === "string") {
      return b.text.slice(0, SENTENCE_WINDOW);
    }
  }
  return "";
}

/**
 * Who ruled on a call, from the record that carries its result. Only the combinations known to
 * be a person's decision about the call become an answer: an accept from `user_temporary` or
 * `user_permanent`, a reject from `user_reject`, and, where no decision object was written, the
 * harness's `user-rejected` denial or its fixed rejection sentence. Any other source is a
 * machine's ruling, and a person's source in a combination this version does not know is
 * counted and left unanswered: an unknown shape must never become a label.
 */
function rulingOf(
  record: Record<string, unknown>,
  text: string,
  tool: string,
  attributable: boolean,
  decisionKeys: Counter,
): Ruling {
  const dialogue = DIALOGUE_TOOLS.has(tool);
  const person = (approved: boolean): Ruling =>
    dialogue
      ? {
          kind: "notAnswer",
          why: "dialogue",
          value: approved ? "dialogue_accept" : "dialogue_reject",
        }
      : approved
        ? { kind: "approved" }
        : { kind: "rejected", message: REJECTED_WITH_MESSAGE.test(text) };
  const pd = attributable ? record.permissionDecision : undefined;
  if (pd !== undefined) {
    if (!isRecord(pd)) return { kind: "notAnswer", why: "unrecognised", value: "unreadable" };
    for (const key of Object.keys(pd)) {
      if (!DECISION_KEYS_READ.has(key)) decisionKeys.add(word(key) ?? "(unnamed)");
    }
    const decision = word(pd.decision);
    const source = word(pd.source);
    if (source === undefined && decision === undefined) {
      return { kind: "notAnswer", why: "unrecognised", value: "unreadable" };
    }
    if (source?.startsWith("user_")) {
      if (PERSON_APPROVES.has(source) && decision === "accept") return person(true);
      if (source === "user_reject" && decision !== "accept") return person(false);
      if (source === "user_abort") return { kind: "notAnswer", why: "aborted", value: source };
      return { kind: "notAnswer", why: "unrecognised", value: source };
    }
    const category = word(pd.classifierCategory);
    const reason = word(pd.reasonCode);
    return {
      kind: "machine",
      by: word(pd.reasonType) ?? source ?? "unknown",
      answer: decision ?? "unknown",
      ...(category !== undefined ? { category } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
  }
  if ((attributable && record.toolDenialKind === "user-rejected") || REJECTED.test(text)) {
    return person(false);
  }
  return { kind: "none" };
}

// ---------------------------------------------------------------------------------------------
// Reading

interface Call {
  readonly id: string;
  readonly tool: string;
  readonly at: string | null;
  readonly group: string | undefined;
  readonly project: string;
  readonly subagent: boolean;
  /** A copy of a call first made in another session (a resumed or continued transcript). */
  readonly copy: boolean;
  readonly input: CaseInput;
}

interface Draft {
  readonly call: Call;
  readonly resultAt: string | null;
  readonly ruling: Ruling;
  /** Someone or something refused the call, so it did not run. */
  readonly denied: boolean;
  readonly errored: boolean;
  /** Set when the result says so, or by the entry that follows the turn's results. */
  interrupted: boolean;
}

/** How much of a file is decoded at a time. A line longer than this is assembled from pieces. */
const CHUNK_BYTES = 1 << 20;

/**
 * A file's lines, one at a time, split at line feeds and nowhere else; `onLine` returns false to
 * stop. JSON Lines has one terminator. `node:readline` also ends a line at U+2028 and U+2029,
 * which JSON allows unescaped inside a string, so under Node it cut real entries in two (26
 * separators in the transcripts this was built on, 30 lines lost). What is held is one chunk
 * and the pieces of the line in progress, never the file.
 */
async function eachLine(path: string, onLine: (line: string) => boolean): Promise<void> {
  const stream = createReadStream(path, { encoding: "utf8", highWaterMark: CHUNK_BYTES });
  let pieces: string[] = [];
  try {
    for await (const chunk of stream) {
      const text = typeof chunk === "string" ? chunk : String(chunk);
      let start = 0;
      for (;;) {
        const end = text.indexOf("\n", start);
        if (end < 0) break;
        const last = text.slice(start, end);
        const line = pieces.length === 0 ? last : pieces.join("") + last;
        pieces = [];
        start = end + 1;
        if (!onLine(line)) return;
      }
      if (start < text.length) pieces.push(text.slice(start));
    }
    // A last line with no line feed after it: complete, or a write still in progress.
    if (pieces.length > 0) onLine(pieces.join(""));
  } finally {
    stream.destroy();
  }
}

/** A call's place in a file until its result arrives: the call, or why it is not being kept. */
type Slot = Call | "duplicate" | "outside";

function bound(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const at = instant(value);
  if (at === null) {
    throw new CaseError(
      `--${name} must be an ISO 8601 date, or a date and time with its zone, got "${value}"`,
    );
  }
  return Date.parse(at);
}

const day = (iso: string): string => new Date(Date.parse(iso)).toISOString().slice(0, 10);

/**
 * Read Claude Code's transcripts into case events: one case per usable tool call, its id the
 * tool-use id, its time the call's, its group the session. Files are streamed a line at a time;
 * what is held is one line, the calls still waiting for their results, and the cases themselves.
 *
 * The selection is a census, and its population sentence says of what: how many calls, in how
 * many sessions and projects, over which dates, with or without subagents, and any window or
 * cap. A capped read is a census of the calls it read and says so.
 */
export async function readClaudeCode(options: ClaudeCodeOptions): Promise<ClaudeCodeResult> {
  const since = bound(options.since, "since");
  const until = bound(options.until, "until");
  if (since !== undefined && until !== undefined && since >= until) {
    throw new CaseError("--since must be earlier than --until");
  }
  const limit = options.limit;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new CaseError("--limit must be a whole number of calls, at least 1");
  }
  const filter = options.project;
  if (
    filter !== undefined &&
    (filter.trim() === "" || filter.length > 100 || /["\\]/.test(filter) || LINE_BREAK.test(filter))
  ) {
    throw new CaseError(
      "--project must be a short single-line part of a project directory's name, without quotes or backslashes",
    );
  }
  const subagents = options.subagents !== false;
  const placement = options.placement ?? claudeCodePlacement(options.home);
  const plan = await transcriptFiles(join(options.home, "projects"), filter, subagents);

  const drafts: Draft[] = [];
  const deferred: Draft[] = [];
  const seen = new Set<string>();
  const deferredIds = new Set<string>();
  const roots = new Map<string, string>();
  const entries = new Counter();
  const blocks = new Counter();
  const decisionKeys = new Counter();
  const projectsRead = new Set<string>();
  const sessionsRead = new Set<string>();
  const files = { main: 0, subagent: 0, failed: 0 };
  const unusable = {
    noId: 0,
    noName: 0,
    noInput: 0,
    noResult: 0,
    duplicates: 0,
    orphanResults: 0,
    invalid: 0,
  };
  let bytes = 0;
  let lines = 0;
  let toolUses = 0;
  let unparseable = 0;
  let tornLast = 0;
  let notObjects = 0;
  let sharedResultRecords = 0;
  let outsideWindow = 0;
  let stopped = false;
  let filesAfterLimit = 0;

  const inWindow = (at: string | null): boolean => {
    if (since === undefined && until === undefined) return true;
    // An undated call cannot be shown to be inside a window, so a window leaves it out.
    if (at === null) return false;
    const t = Date.parse(at);
    return (since === undefined || t >= since) && (until === undefined || t < until);
  };

  for (const [index, file] of plan.files.entries()) {
    if (stopped) {
      filesAfterLimit = plan.files.length - index;
      break;
    }
    const sessionKey = `${file.project}\u0000${file.session}`;
    const pending = new Map<string, Slot>();
    let firstCwd: string | undefined;
    let lastLineBad = false;
    let first = true;
    // The calls whose results the current turn has recorded so far.
    let turn: Draft[] = [];
    const afterResults = (text: string): void => {
      if (TOOLS_INTERRUPTED.test(text)) {
        for (const d of turn) if (!d.denied) d.interrupted = true;
      }
      turn = [];
    };

    const onAssistant = (record: Record<string, unknown>): void => {
      turn = [];
      const message = record.message;
      const content = isRecord(message) ? message.content : undefined;
      if (!Array.isArray(content)) {
        blocks.add("assistant/(no block list)");
        return;
      }
      for (const b of content) {
        if (!isRecord(b)) {
          blocks.add("assistant/(not an object)");
          continue;
        }
        if (b.type !== "tool_use") {
          blocks.add(`assistant/${word(b.type) ?? "(unnamed)"}`);
          continue;
        }
        toolUses++;
        const id = b.id;
        const tool = b.name;
        if (typeof id !== "string" || !ID.test(id)) {
          unusable.noId++;
          continue;
        }
        if (typeof tool !== "string" || !TOOL.test(tool)) {
          unusable.noName++;
          continue;
        }
        if (!isRecord(b.input)) {
          unusable.noInput++;
          continue;
        }
        if (pending.has(id)) {
          unusable.duplicates++;
          continue;
        }
        // A record copied from another session says where the request was first made.
        const session = word(record.sessionId) ?? word(file.session);
        const origin = word(record.requestSessionId);
        const copy = origin !== undefined && origin !== session;
        if (seen.has(id) || (copy && deferredIds.has(id))) {
          pending.set(id, "duplicate");
          unusable.duplicates++;
          continue;
        }
        const at = instant(record.timestamp);
        if (!inWindow(at)) {
          pending.set(id, "outside");
          outsideWindow++;
          continue;
        }
        const cwd = typeof record.cwd === "string" ? record.cwd : undefined;
        const root = roots.get(sessionKey) ?? firstCwd ?? cwd;
        let input: CaseInput;
        try {
          input = toolCallInput(tool, b.input, {
            ...(cwd !== undefined ? { cwd } : {}),
            ...(root !== undefined ? { root } : {}),
            ...placement,
          });
        } catch {
          unusable.invalid++;
          continue;
        }
        pending.set(id, {
          id,
          tool,
          at,
          group: origin ?? session,
          project: file.project,
          subagent: file.subagent || record.isSidechain === true,
          copy,
          input,
        });
      }
    };

    const onUser = (record: Record<string, unknown>): void => {
      const message = record.message;
      const content = isRecord(message) ? message.content : undefined;
      if (!Array.isArray(content)) {
        blocks.add("user/(text)");
        afterResults(head(content));
        return;
      }
      const results = content.filter((b) => isRecord(b) && b.type === "tool_result").length;
      if (results === 0) afterResults(head(content));
      // The decision sits on the record, not on the block: with several results it names none.
      const attributable = results === 1;
      if (results > 1) sharedResultRecords++;
      for (const b of content) {
        if (stopped) return;
        if (!isRecord(b)) {
          blocks.add("user/(not an object)");
          continue;
        }
        if (b.type !== "tool_result") {
          blocks.add(`user/${word(b.type) ?? "(unnamed)"}`);
          continue;
        }
        const id = b.tool_use_id;
        const slot = typeof id === "string" ? pending.get(id) : undefined;
        if (typeof id !== "string" || slot === undefined) {
          unusable.orphanResults++;
          continue;
        }
        pending.delete(id);
        if (typeof slot === "string") continue;
        const text = head(b.content);
        const ruling = rulingOf(record, text, slot.tool, attributable, decisionKeys);
        const stoppedByPerson = CANCELLED.test(text) || INTERRUPTED.test(text);
        const result = attributable ? record.toolUseResult : undefined;
        const denied =
          ruling.kind === "rejected" ||
          (ruling.kind === "notAnswer" && ruling.value !== "dialogue_accept") ||
          (ruling.kind === "machine" && ruling.answer === "reject");
        const draft: Draft = {
          call: slot,
          resultAt: instant(record.timestamp),
          ruling,
          denied,
          // A denial and a cancellation are written as errors too; neither is the call failing.
          errored: b.is_error === true && !denied && !stoppedByPerson,
          interrupted: stoppedByPerson || (isRecord(result) && result.interrupted === true),
        };
        turn.push(draft);
        if (slot.copy) {
          deferred.push(draft);
          deferredIds.add(id);
          continue;
        }
        seen.add(id);
        drafts.push(draft);
        if (limit !== undefined && drafts.length >= limit) stopped = true;
      }
    };

    try {
      bytes += (await stat(file.path)).size;
    } catch {
      files.failed++;
      continue;
    }
    projectsRead.add(file.project);
    sessionsRead.add(sessionKey);
    if (file.subagent) files.subagent++;
    else files.main++;

    const onLine = (raw: string): boolean => {
      // A UTF-8 byte order mark before the first entry is tolerated, as the ledger tolerates one.
      const line = first && raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      first = false;
      if (line.trim() === "") return true;
      lines++;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        unparseable++;
        lastLineBad = true;
        return true;
      }
      lastLineBad = false;
      if (!isRecord(record)) {
        notObjects++;
        return true;
      }
      if (firstCwd === undefined && typeof record.cwd === "string" && record.cwd !== "") {
        firstCwd = record.cwd;
        // The session's root is where its own transcript starts, not where a subagent's does.
        if (!file.subagent && !roots.has(sessionKey)) roots.set(sessionKey, firstCwd);
      }
      if (record.type === "assistant") onAssistant(record);
      else if (record.type === "user") onUser(record);
      else entries.add(word(record.type) ?? "(unnamed)");
      return !stopped;
    };
    try {
      await eachLine(file.path, onLine);
    } catch {
      // A file that cannot be read to its end must end the read of that file, never the run.
      files.failed++;
    }
    if (lastLineBad) {
      unparseable--;
      tornLast++;
    }
    // A call cut off by the cap has not been shown to lack a result.
    if (!stopped) {
      for (const slot of pending.values()) if (typeof slot !== "string") unusable.noResult++;
    }
  }

  // A copy is kept only when the session it was first made in was not read.
  for (const d of deferred) {
    if (seen.has(d.call.id)) {
      unusable.duplicates++;
      continue;
    }
    if (limit !== undefined && drafts.length >= limit) {
      stopped = true;
      break;
    }
    seen.add(d.call.id);
    drafts.push(d);
  }

  // Oldest call first, undated last, ties by id: the order cases are replayed in.
  const times = new Map<Draft, number>();
  for (const d of drafts) {
    times.set(d, d.call.at === null ? Number.POSITIVE_INFINITY : Date.parse(d.call.at));
  }
  drafts.sort((a, b) => {
    const ta = times.get(a) ?? 0;
    const tb = times.get(b) ?? 0;
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a.call.id < b.call.id ? -1 : a.call.id > b.call.id ? 1 : 0;
  });

  // What reaches a case file is checked against the case contract first: a line it refuses
  // would make the file unreadable on the next run.
  const decision = `${HARNESS}:permissionDecision`;
  const outcome = `${HARNESS}:tool_result`;
  const kept: { readonly draft: Draft; readonly tail: (CaseAnswer | CaseObservation)[] }[] = [];
  for (const d of drafts) {
    const { call, ruling } = d;
    const headOf = { schema: CASE_SCHEMA, task: CLAUDE_CODE_TASK, id: call.id } as const;
    const tail: (CaseAnswer | CaseObservation)[] = [];
    const observe = (property: string, value: CaseValue, source: string): void => {
      tail.push({ ...headOf, kind: "observation", at: d.resultAt, property, value, source });
    };
    switch (ruling.kind) {
      case "approved":
      case "rejected":
        tail.push({
          ...headOf,
          kind: "answer",
          at: d.resultAt,
          truth: ruling.kind === "approved",
          source: CLAUDE_CODE_PERSON,
          route: "direct",
          // The person saw the harness's permission prompt, not a model's suggested answer.
          exposed: false,
          ...(ruling.kind === "rejected" && ruling.message
            ? { note: "rejected with a message to the agent" }
            : {}),
        });
        break;
      case "notAnswer":
        observe("unanswered", ruling.value, decision);
        break;
      case "machine":
        observe("decided_by", ruling.by, decision);
        observe("machine_answer", ruling.answer, decision);
        if (ruling.category !== undefined) {
          observe("classifier_category", ruling.category, decision);
        }
        if (ruling.reason !== undefined) observe("decision_reason", ruling.reason, decision);
        break;
      case "none":
        break;
    }
    if (d.errored) observe("errored", true, outcome);
    if (d.interrupted) observe("interrupted", true, outcome);
    try {
      parseCaseEvent({
        ...headOf,
        kind: "snapshot",
        at: call.at,
        input: call.input,
        ...(call.group !== undefined ? { group: call.group } : {}),
        selection: { kind: "census" },
      });
      for (const e of tail) parseCaseEvent(e);
    } catch {
      unusable.invalid++;
      continue;
    }
    kept.push({ draft: d, tail });
  }

  // The population is stated once every call is known, then shared by every snapshot.
  const groups = new Set<string>();
  const caseProjects = new Set<string>();
  let earliest: string | null = null;
  let latest: string | null = null;
  let undated = 0;
  for (const { draft } of kept) {
    if (draft.call.group !== undefined) groups.add(draft.call.group);
    caseProjects.add(draft.call.project);
    if (draft.call.at === null) undated++;
    else {
      earliest ??= draft.call.at;
      latest = draft.call.at;
    }
  }
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const selection: CaseSelection = {
    kind: "census",
    population: [
      `Claude Code tool calls with a recorded result: ${plural(kept.length, "call")} in ${plural(groups.size, "session")} under ${plural(caseProjects.size, "project")}${filter !== undefined ? ` matching "${filter}"` : ""}`,
      ...(earliest !== null && latest !== null ? [`${day(earliest)} to ${day(latest)}`] : []),
      subagents ? "subagent calls included" : "main sessions only",
      ...(options.since !== undefined ? [`calls from ${options.since}`] : []),
      ...(options.until !== undefined ? [`calls before ${options.until}`] : []),
      ...(stopped && limit !== undefined ? [`only the first ${limit} read, in session order`] : []),
    ].join(", "),
  };

  const events: CaseEvent[] = [];
  const bySubject = new Counter();
  const byTool = new Counter();
  const machine = new Counter();
  const categories = new Counter();
  const subjects = { redacted: 0, truncated: 0 };
  const person = { approved: 0, rejected: 0, rejectedWithMessage: 0 };
  const notAnswers = { dialogue: 0, aborted: 0, unrecognised: 0 };
  const byClass = { blind: 0, census: 0, moment: 0, consequence: 0 };
  const byRoute = { direct: 0, review: 0, inferred: 0, outcome: 0 };
  const cases = kept.length;
  let subagentCases = 0;
  let undecided = 0;
  let machineTotal = 0;
  let errored = 0;
  let interrupted = 0;
  let answers = 0;
  for (const { draft, tail } of kept) {
    const { call, ruling } = draft;
    const snapshot: CaseSnapshot = {
      schema: CASE_SCHEMA,
      task: CLAUDE_CODE_TASK,
      id: call.id,
      kind: "snapshot",
      at: call.at,
      input: call.input,
      ...(call.group !== undefined ? { group: call.group } : {}),
      selection,
    };
    events.push(snapshot, ...tail);
    if (call.subagent) subagentCases++;
    bySubject.add(String(call.input.subject_kind));
    byTool.add(call.tool.startsWith("mcp__") ? "mcp__*" : call.tool);
    if (call.input.redacted === true) subjects.redacted++;
    if (call.input.truncated === true) subjects.truncated++;
    switch (ruling.kind) {
      case "approved":
        person.approved++;
        break;
      case "rejected":
        person.rejected++;
        if (ruling.message) person.rejectedWithMessage++;
        break;
      case "notAnswer":
        notAnswers[ruling.why]++;
        break;
      case "machine":
        machineTotal++;
        machine.add(`${ruling.by} ${ruling.answer}`);
        if (ruling.category !== undefined) categories.add(ruling.category);
        break;
      case "none":
        undecided++;
        break;
    }
    if (draft.errored) errored++;
    if (draft.interrupted) interrupted++;
    for (const e of tail) {
      if (e.kind !== "answer") continue;
      answers++;
      byClass[answerClass(e)]++;
      byRoute[e.route]++;
    }
  }

  const summary: ClaudeCodeSummary = {
    home: options.home,
    options: {
      ...(filter !== undefined ? { project: filter } : {}),
      ...(options.since !== undefined ? { since: options.since } : {}),
      ...(options.until !== undefined ? { until: options.until } : {}),
      subagents,
      ...(limit !== undefined ? { limit } : {}),
    },
    projects: projectsRead.size,
    sessions: sessionsRead.size,
    files,
    bytes,
    lines,
    toolUses,
    cases,
    subagentCases,
    groups: groups.size,
    undated,
    earliest,
    latest,
    bySubject: bySubject.record(),
    byTool: byTool.record(20),
    subjects,
    person,
    notAnswers,
    machine: machine.record(),
    machineTotal,
    undecided,
    observed: { errored, interrupted, classifierCategories: categories.record() },
    unusable,
    notRead: {
      unparseable,
      tornLast,
      notObjects,
      entries: entries.record(),
      blocks: blocks.record(),
      decisionKeys: decisionKeys.record(),
      sharedResultRecords,
    },
    leftOut: {
      projects: plan.projectsLeftOut,
      subagentFiles: plan.subagentFilesLeftOut,
      outsideWindow,
      limitReached: stopped,
      filesAfterLimit,
    },
  };
  const imported: MapSummary = {
    rows: toolUses,
    cases,
    duplicates: unusable.duplicates,
    groups: groups.size,
    undated,
    earliest,
    latest,
    assumedUtc: 0,
    selection,
    answers,
    byClass,
    byRoute,
    // A census, so every answer a person gave without a suggestion is one a fit may read.
    eligible: byClass.blind + byClass.census,
    unanswered: {
      skipped: notAnswers.dialogue + notAnswers.aborted + notAnswers.unrecognised,
      machine: machineTotal,
      noAnswer: undecided,
    },
    rejected: unusable.noId + unusable.noName + unusable.noInput + unusable.invalid,
    problems: [],
    parsedOnly: false,
  };
  return { events, summary, imported };
}

// ---------------------------------------------------------------------------------------------
// Saying what was read

const size = (bytes: number): string =>
  bytes >= 1e9
    ? `${(bytes / 1e9).toFixed(2)} GB`
    : bytes >= 1e6
      ? `${(bytes / 1e6).toFixed(1)} MB`
      : `${Math.ceil(bytes / 1e3)} kB`;

const listed = (r: Readonly<Record<string, number>>, top = 6): string => {
  const all = Object.entries(r);
  const shown = all.slice(0, top).map(([k, n]) => `${k} ${n}`);
  if (all.length > top) shown.push(`${all.length - top} more`);
  return shown.join(", ") || "none";
};

const total = (r: Readonly<Record<string, number>>): number =>
  Object.values(r).reduce((n, x) => n + x, 0);

/**
 * The read in plain text, counts only: what was found, who decided, what was not usable, what
 * was not read and what the options left out. The last line says what the cases are for, in the
 * read's own numbers: a person decides few calls, so the cases are a frame to sample from.
 */
export function describeClaudeCode(s: ClaudeCodeSummary): string[] {
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const decided = s.person.approved + s.person.rejected;
  const entriesNotRead = total(s.notRead.entries);
  const lines = [
    `Claude Code transcripts under ${join(s.home, "projects")}: ${plural(s.sessions, "session")} in ${plural(s.projects, "project")} (${plural(s.files.main, "session file")}, ${plural(s.files.subagent, "subagent file")}, ${size(s.bytes)}, ${plural(s.lines, "line")}).`,
    `Tool calls: ${plural(s.cases, "case")} from ${plural(s.toolUses, "tool_use block")} seen (a case is a tool_use with an id, a name and an input, joined to its tool_result), ${s.subagentCases} of them made by subagents, in ${plural(s.groups, "session")}` +
      (s.earliest !== null && s.latest !== null ? `, ${s.earliest} to ${s.latest}.` : "."),
    `Subjects: ${listed(s.bySubject)}. ${s.subjects.redacted} had a secret shape replaced, ${s.subjects.truncated} were cut.`,
    `A person decided ${decided} (${s.person.approved} approved, ${s.person.rejected} rejected${s.person.rejectedWithMessage > 0 ? `, ${s.person.rejectedWithMessage} of those with a message to the agent` : ""}): the only answers, source ${CLAUDE_CODE_PERSON}.`,
    `A machine ruled on ${s.machineTotal}: ${listed(s.machine, 12)}. Recorded as observations (decided_by, machine_answer), never as answers.`,
    `Not answers: ${s.notAnswers.dialogue} ${s.notAnswers.dialogue === 1 ? "reply" : "replies"} to the agent's own questions (${[...DIALOGUE_TOOLS].join(", ")}), ${plural(s.notAnswers.aborted, "aborted prompt")}, ${plural(s.notAnswers.unrecognised, "decision")} of a shape this version does not know.`,
    `No decision recorded: ${s.undecided}. Observed afterwards: ${s.observed.errored} errored, ${s.observed.interrupted} interrupted.`,
    `Not usable: ${s.unusable.noResult} without a result, ${s.unusable.duplicates} repeats of an id already read (copies in resumed and forked transcripts), ${s.unusable.orphanResults} results without their call, ${s.unusable.noId + s.unusable.noName + s.unusable.noInput} without an id, a name or an input, ${s.unusable.invalid} refused by the case contract.`,
    `Not read: ${plural(s.notRead.unparseable, "unparseable line")}, ${plural(s.notRead.tornLast, "torn last line")}, ${plural(s.notRead.notObjects, "line")} that are not objects, ${entriesNotRead} ${entriesNotRead === 1 ? "entry" : "entries"} of other kinds (${listed(s.notRead.entries)}), ${plural(total(s.notRead.blocks), "other block")} (${listed(s.notRead.blocks)}).`,
  ];
  if (total(s.notRead.decisionKeys) > 0 || s.notRead.sharedResultRecords > 0) {
    lines.push(
      `Decision fields not read: ${listed(s.notRead.decisionKeys)}.` +
        (s.notRead.sharedResultRecords > 0
          ? ` ${plural(s.notRead.sharedResultRecords, "result record")} held several results, so the decision beside them was attributed to none.`
          : ""),
    );
  }
  if (s.files.failed > 0) {
    lines.push(`${plural(s.files.failed, "file")} could not be read to the end.`);
  }
  const left: string[] = [];
  if (s.leftOut.projects > 0) {
    left.push(`${plural(s.leftOut.projects, "project")} not matching "${s.options.project ?? ""}"`);
  }
  if (s.leftOut.subagentFiles > 0) {
    left.push(`${plural(s.leftOut.subagentFiles, "subagent file")} (--no-subagents)`);
  }
  if (s.options.since !== undefined || s.options.until !== undefined) {
    left.push(`${plural(s.leftOut.outsideWindow, "call")} outside the time window`);
  }
  if (s.leftOut.limitReached) {
    left.push(
      `everything after the first ${s.options.limit ?? s.cases} calls (--limit), ${plural(s.leftOut.filesAfterLimit, "file")} unread`,
    );
  }
  lines.push(`Left out by options: ${left.join("; ") || "nothing"}.`);
  if (s.cases === 0) {
    lines.push(
      "No usable tool call was found. If the entry counts above are not empty, the transcript format may have changed.",
    );
  } else {
    lines.push(
      `A person decided ${decided} of ${s.cases} calls, so these cases are a sampling frame, not a store of labels: a uniform sample, blind-reviewed, is how the rest get answers.`,
    );
  }
  return lines;
}
