/**
 * What an export holds, read in code before anything is asked of a model: for each column how
 * much is filled, how many values it takes, what every value reads as, and from that the role
 * the column looks like it plays in a decision (the id, when the case was faced, the unit of
 * independence, the answer, who gave it, what was recorded afterwards, the evidence).
 *
 * Every role is a proposal with its reason in a phrase. A wrong guess that is visible costs one
 * edit; a guess presented as a fact is believed. Where a guess could turn something into
 * evidence that should not be, the cautious reading wins: a column that might have been written
 * after the decision is proposed as an observation, because evidence the gate will not have
 * when it acts makes history look easy and fails live.
 *
 * Two facts decide what the answers are worth: which cases the file holds, and whether the
 * person had seen a suggestion. Neither is in any column, so nothing here proposes them.
 */

import type { ColumnType, Selector } from "./files.ts";
import { type ExportFormat, type ExportTable, select } from "./read.ts";

export const PROFILE_SCHEMA = "ratchet.profile/1";

/** A column's distinct values are listed when there are at most this many. */
export const LISTED_VALUES = 20;

export interface ValueCount {
  readonly value: string;
  readonly count: number;
}

export interface NumberRange {
  readonly min: number;
  readonly max: number;
  /** Observed quartiles by nearest rank, so each is a value the column holds. */
  readonly p25: number;
  readonly p50: number;
  readonly p75: number;
  readonly integers: boolean;
}

export interface DateRange {
  readonly earliest: string;
  readonly latest: string;
  /** Values with a time of day and no zone. Ingest reads them as UTC and says how many. */
  readonly zoneless: number;
}

/** Lengths in characters, and the words in the median value. */
export interface LengthRange {
  readonly min: number;
  readonly median: number;
  readonly p90: number;
  readonly max: number;
  readonly words: number;
}

/**
 * The map type whose parser accepts every filled value, `empty` when nothing is filled, or
 * `mixed` when no one type reads the column (lists, objects, or text beside numbers in JSON).
 */
export type ProfileType = ColumnType | "mixed" | "empty";

export interface ColumnProfile {
  /** How a map names the column: a CSV header, a top-level key, or a JSON Pointer. */
  readonly column: Selector;
  readonly filled: number;
  /** Filled rows over all rows. */
  readonly share: number;
  readonly distinct: number;
  readonly type: ProfileType;
  /** The parsers that accept every filled value. A code such as "007" reads as a number and is kept a string. */
  readonly reads: readonly ("number" | "boolean" | "date")[];
  /** Every distinct value, most frequent first, when there are few and the column is not free text. */
  readonly values?: readonly ValueCount[];
  readonly number?: NumberRange;
  readonly date?: DateRange;
  readonly length?: LengthRange;
  /** Why ingest could not read the column as what it looks like, and what would fix it. */
  readonly hint?: string;
}

export interface ExportProfile {
  readonly schema: typeof PROFILE_SCHEMA;
  readonly format: ExportFormat;
  readonly rows: number;
  readonly columns: readonly ColumnProfile[];
}

/**
 * - `id`, `time`, `group`: the map's `id`, `at` and `group`.
 * - `answer`, `answer-time`, `decider`, `note`: the map's `answer.from`, `.at`, `.by.from`, `.note`.
 * - `later`: looks recorded after the decision. An observation, never an input.
 * - `text`: free text someone outside the system of record wrote. An input shown untrusted.
 * - `input`: decision-time evidence.
 * - `none`: nothing a map can use (empty, unreadable as one type, or unnameable).
 */
export type ColumnRole =
  | "id"
  | "time"
  | "group"
  | "answer"
  | "answer-time"
  | "decider"
  | "note"
  | "later"
  | "text"
  | "input"
  | "none";

export interface RoleProposal {
  readonly column: Selector;
  readonly role: ColumnRole;
  /** Why, in a phrase. A guess read off names and values, never a finding. */
  readonly reason: string;
}

export interface Proposals {
  /** One proposal per column, in the export's column order. */
  readonly roles: readonly RoleProposal[];
  readonly id?: Selector;
  readonly time?: Selector;
  readonly group?: Selector;
  readonly answer?: Selector;
  readonly answerTime?: Selector;
  readonly decider?: Selector;
  readonly note?: Selector;
  /** What the roles leave open: no group found, no column unique, a date no parser reads. */
  readonly notes: readonly string[];
}

const LINE_BREAK = /[\r\n\v\f\u0085\u2028\u2029]/;
const singleLine = (s: string): boolean => s.trim() !== "" && !LINE_BREAK.test(s);

/** Empty as `map.ts` reads it: null, absent, or blank text. */
const blank = (raw: unknown): boolean =>
  raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "");

const scalar = (raw: unknown): raw is string | number | boolean =>
  typeof raw === "string" ||
  typeof raw === "boolean" ||
  (typeof raw === "number" && Number.isFinite(raw));

// The three readers below must agree with `convert` in `map.ts`: a column is given a type only
// when ingest would read every filled value as that type, so a scaffolded map rejects no row.
// `tests/cases-profile.test.ts` holds them to it.

function asNumber(raw: unknown): number | undefined {
  if (typeof raw !== "number" && typeof raw !== "string") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function asBoolean(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  const s = String(raw).trim().toLowerCase();
  if (["true", "yes", "y", "1"].includes(s)) return true;
  if (["false", "no", "n", "0"].includes(s)) return false;
  return undefined;
}

const ISO =
  /^(\d{4}-\d\d-\d\d)(?:T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.\d+)?)?(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/i;

function asInstant(raw: unknown): { readonly ms: number; readonly zoneless: boolean } | undefined {
  if (typeof raw !== "string") return undefined;
  // As `map.ts` reads it: a space between date and time is the "T".
  const s = raw.trim().replace(/^(\d{4}-\d\d-\d\d) (?=\d)/, "$1T");
  const m = ISO.exec(s);
  if (!m) return undefined;
  const day = new Date(m[1] as string);
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== m[1]) return undefined;
  if (!m[2]) return { ms: day.getTime(), zoneless: false };
  const instant = new Date(m[5] ? s : `${s}Z`).getTime();
  return Number.isFinite(instant) ? { ms: instant, zoneless: !m[5] } : undefined;
}

/** A value ingest would read as a number and that is really a code: "007", or a 19-digit id. */
const CODED = /^[+-]?(?:0\d|\d{16,}$)/;
/** A date written some other way (01/02/2026, 2 Jan 2026). `map.ts` reads ISO 8601 only. */
const DATE_LIKE = /^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}(?:[ T,]+\d{1,2}:\d{2}.*)?$/;
const FLAG_NAME = /^(?:is|has|was|did|can|should)$/;

/** Nearest-rank quantile of an ascending list. */
function quantile(sorted: readonly number[], q: number): number {
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[i] as number;
}

/** A header as lowercase words: `decidedBy`, `decided_by` and `/audit/decided-by` all end in decided, by. */
function words(column: string): string[] {
  return column
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

interface Scanned {
  readonly profile: ColumnProfile;
  readonly cells: readonly unknown[];
  /** A date column's instants row by row; undefined where the cell is empty. */
  readonly instants: readonly (number | undefined)[];
  /** Every filled value could be a case id or a group: one line of text or a safe integer. */
  readonly identifiers: boolean;
  readonly words: readonly string[];
  /** False when a map cannot name the column (a header that spans lines). */
  readonly nameable: boolean;
}

const escapeToken = (s: string): string => s.replaceAll("~", "~0").replaceAll("/", "~1");

/** A top-level name is the selector itself; anything deeper, or a key that starts with "/", is a pointer. */
const selectorOf = (path: readonly string[]): Selector =>
  path.length === 1 && !(path[0] as string).startsWith("/")
    ? (path[0] as string)
    : `/${path.map(escapeToken).join("/")}`;

const MAX_DEPTH = 4;

/**
 * The columns of an export. A CSV has its headers. In JSON Lines an object nested under a key is
 * opened into one column per leaf, each named by its pointer, because a case input is a flat
 * scalar and the map is where nesting is flattened. A list stays one column that nothing can read.
 */
function discover(table: ExportTable): string[][] {
  if (table.format === "csv") return table.columns.map((c) => [c]);
  const found: string[][] = [];
  const walk = (path: string[]): void => {
    const keys = new Set<string>();
    let leaves = 0;
    let objects = 0;
    for (const row of table.rows) {
      const v = select(row, path);
      if (v !== null && typeof v === "object" && !Array.isArray(v)) {
        objects++;
        for (const k of Object.keys(v)) keys.add(k);
      } else if (v !== null && v !== undefined) leaves++;
    }
    const open = objects > 0 && path.length < MAX_DEPTH;
    if (leaves > 0 || !open) found.push(path);
    if (open) for (const k of keys) walk([...path, k]);
  };
  for (const c of table.columns) walk([c]);
  return found;
}

function scanColumn(table: ExportTable, path: readonly string[]): Scanned {
  const column = selectorOf(path);
  const name = words(column);
  const rows = table.rows.length;
  const cells = table.rows.map((row) => select(row, path));
  const counts = new Map<string, number>();
  const instants: (number | undefined)[] = [];
  const numbers: number[] = [];
  const lengths: number[] = [];
  const wordCounts: number[] = [];
  let filled = 0;
  let nested = 0;
  let strings = 0;
  let coded = 0;
  let booleans = 0;
  let bits = 0;
  let dates = 0;
  let zoneless = 0;
  let dateLike = 0;
  let numberLike = 0;
  let breaks = 0;
  let identifiers = true;
  let earliest = Number.POSITIVE_INFINITY;
  let latest = Number.NEGATIVE_INFINITY;
  for (const raw of cells) {
    if (blank(raw)) {
      instants.push(undefined);
      continue;
    }
    filled++;
    if (!scalar(raw)) {
      nested++;
      identifiers = false;
      instants.push(undefined);
      const key = JSON.stringify(raw);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      continue;
    }
    const key = String(raw).trim();
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (!(typeof raw === "string" ? singleLine(raw) : Number.isSafeInteger(raw))) {
      identifiers = false;
    }
    const n = asNumber(raw);
    if (n !== undefined) {
      numbers.push(n);
      if (typeof raw === "string" && CODED.test(key)) coded++;
    } else {
      const bare = key.replace(/[$€£¥,%\s()]/g, "");
      if (bare !== "" && asNumber(bare) !== undefined) numberLike++;
    }
    if (asBoolean(raw) !== undefined) {
      booleans++;
      if (key === "0" || key === "1") bits++;
    }
    const instant = asInstant(raw);
    instants.push(instant?.ms);
    if (instant) {
      dates++;
      earliest = Math.min(earliest, instant.ms);
      latest = Math.max(latest, instant.ms);
      if (instant.zoneless) zoneless++;
    } else if (DATE_LIKE.test(key)) dateLike++;
    if (typeof raw === "string") {
      strings++;
      lengths.push(raw.length);
      wordCounts.push(key.split(/\s+/).length);
      if (LINE_BREAK.test(key)) breaks++;
    }
  }
  lengths.sort((a, b) => a - b);
  wordCounts.sort((a, b) => a - b);
  numbers.sort((a, b) => a - b);

  const flag = name.some((w) => FLAG_NAME.test(w)) || name.at(-1) === "flag";
  let type: ProfileType;
  if (filled === 0) type = "empty";
  else if (nested > 0) type = "mixed";
  else if (dates === filled) type = "date";
  else if (booleans === filled && (bits === 0 || (bits === filled && flag))) type = "boolean";
  else if (numbers.length === filled && coded === 0) type = "number";
  else if (strings === filled) {
    const prose = quantile(wordCounts, 0.5) >= 4 || quantile(lengths, 0.9) >= 60 || breaks > 0;
    type = prose ? "text" : "string";
  } else type = "mixed";

  const reads: ("number" | "boolean" | "date")[] = [];
  if (filled > 0 && numbers.length === filled) reads.push("number");
  if (filled > 0 && booleans === filled) reads.push("boolean");
  if (filled > 0 && dates === filled) reads.push("date");

  let hint: string | undefined;
  if (nested > 0) {
    hint = `holds a list or an object on ${nested} of ${rows} rows; a case input is one flat value`;
  } else if (type === "mixed") {
    hint =
      "holds text on some rows and numbers or true/false on others; ingest reads a column as one type";
  } else if (
    (type === "string" || type === "text") &&
    dateLike > 0 &&
    dateLike + dates === filled
  ) {
    hint =
      "reads as dates in a form ingest does not parse; it reads ISO 8601 (2026-03-01, 2026-03-01T14:05:00Z or 2026-03-01 14:05:00)";
  } else if (type === "string" && numberLike > 0 && numberLike + numbers.length === filled) {
    hint =
      "reads as numbers written with currency signs, separators or percent signs; ingest reads plain numbers (1234.5)";
  }

  const listed = counts.size <= LISTED_VALUES && type !== "text" && type !== "mixed";
  const profile: ColumnProfile = {
    column,
    filled,
    share: rows === 0 ? 0 : Math.round((filled / rows) * 10_000) / 10_000,
    distinct: counts.size,
    type,
    reads,
    ...(listed && filled > 0
      ? {
          values: [...counts]
            .map(([value, count]) => ({ value, count }))
            .sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : 1)),
        }
      : {}),
    ...(type === "number"
      ? {
          number: {
            min: numbers[0] as number,
            max: numbers.at(-1) as number,
            p25: quantile(numbers, 0.25),
            p50: quantile(numbers, 0.5),
            p75: quantile(numbers, 0.75),
            integers: numbers.every(Number.isInteger),
          },
        }
      : {}),
    ...(type === "date"
      ? {
          date: {
            earliest: new Date(earliest).toISOString(),
            latest: new Date(latest).toISOString(),
            zoneless,
          },
        }
      : {}),
    ...(type === "string" || type === "text"
      ? {
          length: {
            min: lengths[0] as number,
            median: quantile(lengths, 0.5),
            p90: quantile(lengths, 0.9),
            max: lengths.at(-1) as number,
            words: quantile(wordCounts, 0.5),
          },
        }
      : {}),
    ...(hint !== undefined ? { hint } : {}),
  };
  return { profile, cells, instants, identifiers, words: name, nameable: singleLine(column) };
}

/** One pass over a table serves both its profile and its proposals; a table is never mutated. */
const scans = new WeakMap<ExportTable, Scanned[]>();

function scan(table: ExportTable): Scanned[] {
  let scanned = scans.get(table);
  if (scanned === undefined) {
    scanned = discover(table).map((p) => scanColumn(table, p));
    scans.set(table, scanned);
  }
  return scanned;
}

/** Profile every column of an export. Pure: the same table gives the same profile. */
export function profileExport(table: ExportTable): ExportProfile {
  return {
    schema: PROFILE_SCHEMA,
    format: table.format,
    rows: table.rows.length,
    columns: scan(table).map((c) => c.profile),
  };
}

// ---------------------------------------------------------------------------
// Vocabulary. Names and values are the only signal a file carries about what a column is for.
// ---------------------------------------------------------------------------

const set = (text: string): ReadonlySet<string> => new Set(text.split(" "));

const ID_WORDS = set("id uuid guid key ref reference number num no");
const GROUP_WORDS = set(
  "customer user account client session org organization organisation tenant member patient merchant vendor seller buyer author template thread conversation device household company repo repository subscriber applicant borrower claimant payer sender requester requestor email ip visitor contact shop store supplier student driver",
);
const FACED_STRONG = set(
  "requested submitted received opened filed reported asked raised queued arrived incoming inbound",
);
const FACED = set(
  "created started posted placed logged request submission creation intake entered",
);
const PLAIN_TIME = set("timestamp ts date time datetime when at on utc event record row entry");
const DECIDED = set(
  "decided decision resolved resolution closed approved denied rejected reviewed completed processed answered actioned handled finished settled adjudicated determined moderated labeled labelled done",
);
const EDITED = set("updated modified changed edited deleted archived synced exported refreshed");
const OUTCOME = set(
  "outcome reversed reversal reverted rollback chargeback disputed dispute appealed appeal overturned reopened churned complaint csat nps satisfaction readmitted defaulted followup",
);
const ANSWER_STRONG = set(
  "decision verdict ruling disposition determination approved approval accepted label answer adjudication judgement judgment routed assigned triage triaged classified classification moderated flagged",
);
const ANSWER_WEAK = set("status result outcome resolution action state response review");
const DECIDER_NOUNS = set(
  "decider reviewer approver assignee agent operator handler moderator adjudicator analyst officer resolver rater annotator labeler labeller examiner underwriter",
);
/** Verbs of whoever brought the case. `created_by` is evidence; any other `..._by` is who dealt with it. */
const ASKER_VERBS = set(
  "requested submitted received opened filed reported asked raised queued created started posted placed logged entered sent ordered purchased written authored referred uploaded paid signed owned",
);
/** The case's own status or result, as against the status of something the case is about. */
const AFTERMATH = set(
  "status result resolution response resolved closed handled processed denied rejected reviewed decided adjudicated actioned answered settled determined",
);
const CASE_WORDS = set(
  "ticket case request final current overall review decision approval at on date time code type",
);
const NOTE_WORDS = set(
  "note notes comment comments rationale explanation justification remark remarks reason",
);
const NOTE_OWNERS = set(
  "decision decided denial approval rejection reviewer review resolution resolved agent internal staff moderator adjudicator closing closure approver decider",
);

const YES_WORDS = set(
  "approve approved accept accepted allow allowed grant granted pass passed ok",
);
const NO_WORDS = set(
  "deny denied reject rejected decline declined refuse refused block blocked fail failed disallow disallowed",
);
const PLAIN_YES = set("yes y true t");
const PLAIN_NO = set("no n false f");

/**
 * The truth a source value plainly states, or undefined. Only a closed list of words counts, and
 * a bare 1 or 0 only when the column holds nothing else: anything else ("escalated", "pending",
 * an empty cell) is a person's to sort, because sorting it decides what counts as an answer.
 */
export function readsYesNo(value: string, all: readonly string[]): boolean | undefined {
  const v = value.trim().toLowerCase();
  if (YES_WORDS.has(v) || PLAIN_YES.has(v)) return true;
  if (NO_WORDS.has(v) || PLAIN_NO.has(v)) return false;
  if ((v === "1" || v === "0") && all.every((x) => x.trim() === "1" || x.trim() === "0")) {
    return v === "1";
  }
  return undefined;
}

const rowsText = (k: number, n: number): string => (k === n ? "every row" : `${k} of ${n} rows`);

/** A phrase describing what a column holds, for an input's reason. */
function holds(p: ColumnProfile, rows: number): string {
  const partial = p.filled === rows ? "" : `, filled on ${p.filled} of ${rows} rows`;
  const hint = p.hint !== undefined ? `; ${p.hint}` : "";
  const first = p.values?.[0]?.value;
  if (p.distinct === 1 && first !== undefined) {
    return `one value${p.filled === rows ? " on every row" : ""} (${JSON.stringify(first)})${partial}${hint}`;
  }
  switch (p.type) {
    case "number":
      return `${p.number?.integers ? "whole numbers" : "numbers"} from ${p.number?.min} to ${p.number?.max}${partial}`;
    case "date":
      return `dates from ${p.date?.earliest.slice(0, 10)} to ${p.date?.latest.slice(0, 10)}${partial}`;
    case "boolean":
      return `true or false${partial}`;
    case "text":
      return `free text, ${p.length?.words} words at the median and up to ${p.length?.max} characters${partial}${hint}`;
    default:
      return `${p.distinct} ${p.values !== undefined ? "values" : "short values"}${
        p.values !== undefined && p.distinct <= 5
          ? ` (${p.values.map((v) => v.value).join(", ")})`
          : ""
      }${partial}${hint}`;
  }
}

/**
 * Propose a role for every column of an export, each with its reason. Deterministic, and it
 * reads names and values only: no model is asked, and nothing here is evidence about the
 * decision. Columns compete in a fixed order (answer, id, time, what was recorded later, group,
 * then evidence), so a column takes the first role it fits.
 */
export function proposeRoles(table: ExportTable): Proposals {
  const rows = table.rows.length;
  const cols = scan(table);
  const taken = new Map<Selector, RoleProposal>();
  const notes: string[] = [];
  const give = (c: Scanned, role: ColumnRole, reason: string): void => {
    taken.set(c.profile.column, { column: c.profile.column, role, reason });
  };
  const free = (c: Scanned): boolean => !taken.has(c.profile.column);
  const named = (c: Scanned, vocabulary: ReadonlySet<string>): boolean =>
    c.words.some((w) => vocabulary.has(w));
  /** One type reads the whole column, so a map can carry it. */
  const typed = (c: Scanned): boolean => c.profile.type !== "mixed" && c.profile.type !== "empty";

  for (const c of cols) {
    if (!c.nameable) give(c, "none", "its header spans lines, so a map cannot name it");
    else if (c.profile.type === "empty") give(c, "none", "empty on every row");
  }

  // Who decided is named before the answer is sought: "approved_by" must not read as "approved".
  const deciders = cols.filter(
    (c) =>
      free(c) &&
      c.identifiers &&
      c.profile.type !== "date" &&
      c.profile.type !== "text" &&
      !named(c, NOTE_WORDS) &&
      (named(c, DECIDER_NOUNS) || (c.words.includes("by") && !named(c, ASKER_VERBS))),
  );

  // The answer: few values on most rows, with a name or values that look like a decision.
  const scored = cols
    .filter((c) => free(c) && !deciders.includes(c) && !named(c, NOTE_WORDS))
    .flatMap((c) => {
      const p = c.profile;
      if (p.values === undefined || p.distinct > 12 || p.share < 0.5) return [];
      const all = p.values.map((v) => v.value);
      const bit = all.every((v) => v === "0" || v === "1");
      if (p.type !== "string" && p.type !== "boolean" && !(p.type === "number" && bit)) return [];
      const lower = all.map((v) => v.toLowerCase());
      const yes = lower.some((v) => YES_WORDS.has(v));
      const no = lower.some((v) => NO_WORDS.has(v));
      const plain = all.some((v) => readsYesNo(v, all) !== undefined);
      const strong = named(c, ANSWER_STRONG);
      const weak = named(c, ANSWER_WEAK);
      if (!(strong || (weak && plain) || (yes && no))) return [];
      const score = (strong ? 4 : 0) + (weak ? 1 : 0) + (yes && no ? 3 : yes || no ? 1 : 0);
      const why =
        strong || weak
          ? `named like a decision${yes && no ? ", with values that read as one" : ""}`
          : "its values read as a decision";
      return [{ c, score, why }];
    })
    .sort((a, b) => b.score - a.score);
  const answer = scored[0]?.c;
  if (answer !== undefined) {
    const p = answer.profile;
    give(
      answer,
      "answer",
      `${p.distinct} value${p.distinct === 1 ? "" : "s"} on ${rowsText(p.filled, rows)}, ${scored[0]?.why}`,
    );
  }
  // A second column that reads as a decision is kept out of the evidence: shown to a model it
  // would hand over the answer.
  for (const { c, why } of scored.slice(1)) {
    give(c, "later", `also ${why}; kept out of the evidence in case it restates the answer`);
  }

  const decider = answer !== undefined ? deciders.find(free) : undefined;
  if (decider !== undefined) {
    give(decider, "decider", `named like who decided, ${decider.profile.distinct} values`);
  }
  for (const c of deciders.filter(free)) {
    give(c, "later", "named like who decided, which is known only once the case is decided");
  }

  // The id: unique and filled on every row. A name that says id wins; a customer's id loses to
  // a request's, and a timestamp or an amount is a last resort.
  const idScore = (c: Scanned): number => {
    const p = c.profile;
    const last = c.words.at(-1);
    let s = last !== undefined && ID_WORDS.has(last) ? 3 : named(c, ID_WORDS) ? 2 : 0;
    if (named(c, GROUP_WORDS)) s -= 1;
    if (p.type === "date" || p.type === "text" || (p.type === "number" && !p.number?.integers)) {
      s -= 3;
    }
    return s;
  };
  const identifying = cols.filter((c) => free(c) && c.identifiers);
  const unique = identifying
    .filter((c) => c.profile.filled === rows && c.profile.distinct === rows)
    .sort((a, b) => idScore(b) - idScore(a));
  let id = unique[0];
  if (id !== undefined) {
    const s = idScore(id);
    give(
      id,
      "id",
      `unique and filled on all ${rows} rows${
        named(id, ID_WORDS) ? ", named like an id" : ""
      }${s < 0 ? `; a ${id.profile.type} makes a fragile id, so prefer a real one if the source has it` : ""}`,
    );
  } else {
    id = identifying
      .filter((c) => named(c, ID_WORDS) && c.profile.distinct >= 0.9 * rows)
      .sort((a, b) => b.profile.distinct - a.profile.distinct)[0];
    if (id !== undefined) {
      give(
        id,
        "id",
        `named like an id, but only ${id.profile.distinct} values over ${rows} rows: some rows share one or lack one`,
      );
      notes.push(
        `No column is unique and filled on every row. ${id.profile.column} comes closest; ingest folds identical rows that share an id into one case and refuses the export when two rows with one id differ.`,
      );
    } else {
      notes.push(
        "No column can serve as an id: none is unique on every row or named like one. A case needs an id that stays the same across exports; add one to the export.",
      );
    }
  }

  // When the decision was faced. Only a name can say which date that is, so a date nobody named
  // for a request or a decision is never proposed: a due date read as the decision time would
  // make an old decision look like one made after the freeze.
  const dates = cols.filter((c) => free(c) && c.profile.type === "date");
  const median = (c: Scanned): number => {
    const ms = (c.instants.filter((x) => x !== undefined) as number[]).sort((a, b) => a - b);
    return quantile(ms, 0.5);
  };
  const timeScore = (c: Scanned): number => {
    if (named(c, EDITED) || named(c, OUTCOME)) return -1;
    if (named(c, FACED_STRONG)) return 4;
    if (named(c, FACED)) return 3;
    if (c.words.length > 0 && c.words.every((w) => PLAIN_TIME.has(w))) return 2;
    if (named(c, DECIDED)) return 1;
    return 0;
  };
  const time = dates
    .filter((c) => c.profile.share >= 0.9 && timeScore(c) >= 1)
    .sort((a, b) => timeScore(b) - timeScore(a) || median(a) - median(b))[0];
  if (time !== undefined) {
    const s = timeScore(time);
    const on = `a date on ${rowsText(time.profile.filled, rows)}`;
    give(
      time,
      "time",
      s >= 3
        ? `${on}, named like when the case arrived`
        : s === 2
          ? `${on} with a plain name`
          : `${on}, named like when the case was decided: the nearest the file has to when it was faced`,
    );
  } else if (dates.length > 0) {
    notes.push(
      `No decision time proposed: ${dates.map((c) => c.profile.column).join(", ")} ${
        dates.length === 1 ? "is a date" : "are dates"
      } and none is named like when a case arrived or was decided. Set "at" in map.json if one is. Undated cases seal no holdout and never count as decisions made after a freeze.`,
    );
  }
  for (const c of cols) {
    if (free(c) && c.profile.hint?.startsWith("reads as dates") && timeScore(c) >= 1) {
      notes.push(
        `${c.profile.column} is named like a decision time and ${c.profile.hint}. Rewrite it in the export to use it as "at".`,
      );
    }
  }

  // Recorded later, by name.
  for (const c of cols) {
    if (!free(c) || !typed(c)) continue;
    if (named(c, OUTCOME)) give(c, "later", "named like an outcome");
    else if (c.profile.type === "date" && named(c, EDITED)) {
      give(c, "later", "named like a later edit of the record");
    }
  }

  // Recorded later, by date: after the decision time on most rows where both are filled.
  let answerTime: Scanned | undefined;
  if (time !== undefined) {
    const after = dates.filter(free).flatMap((c) => {
      let both = 0;
      let later = 0;
      for (const [i, t] of time.instants.entries()) {
        const x = c.instants[i];
        if (t === undefined || x === undefined) continue;
        both++;
        if (x > t) later++;
      }
      return both > 0 && later > both / 2 ? [{ c, both, later }] : [];
    });
    answerTime =
      answer !== undefined && timeScore(time) > 1
        ? after.find((a) => named(a.c, DECIDED) && a.c.profile.share >= 0.5)?.c
        : undefined;
    for (const a of after) {
      const when = `dated after ${time.profile.column} on ${rowsText(a.later, a.both)}`;
      if (a.c === answerTime) {
        give(a.c, "answer-time", `${when}, named like when the case was decided`);
      } else give(a.c, "later", when);
    }
  }

  // The decider's own reason is part of the answer, never evidence for it.
  const noted = cols.filter(
    (c) =>
      free(c) &&
      (c.profile.type === "text" || c.profile.type === "string") &&
      named(c, NOTE_WORDS) &&
      named(c, NOTE_OWNERS),
  );
  const note = answer !== undefined ? noted[0] : undefined;
  if (note !== undefined) give(note, "note", "named like the reason the decider gave");
  for (const c of noted.filter(free)) give(c, "later", "named like a note written when deciding");

  // Recorded later, by where it is filled: almost only on one answer, at twice the rate of the
  // rest. The same test `validate` applies to a state entry, made before the column is one.
  if (answer !== undefined) {
    const answers = answer.cells.map((raw) => (blank(raw) ? undefined : String(raw).trim()));
    const totals = new Map<string, number>();
    for (const a of answers) if (a !== undefined) totals.set(a, (totals.get(a) ?? 0) + 1);
    const answeredRows = answers.filter((a) => a !== undefined).length;
    for (const c of cols) {
      if (!free(c) || !typed(c) || c.profile.filled === rows) continue;
      const by = new Map<string, number>();
      let filled = 0;
      for (const [i, raw] of c.cells.entries()) {
        const a = answers[i];
        if (a === undefined || blank(raw)) continue;
        filled++;
        by.set(a, (by.get(a) ?? 0) + 1);
      }
      if (filled < 5) continue;
      for (const [a, n] of by) {
        const total = totals.get(a) as number;
        const other = answeredRows - total;
        if (other >= 5 && n >= 0.95 * filled && n / total >= 2 * ((filled - n) / other)) {
          give(
            c,
            "later",
            `filled almost only where ${answer.profile.column} is ${JSON.stringify(a)} (${n} of ${filled} filled rows)`,
          );
          break;
        }
      }
    }
  }

  // Named for the decision, or for the case's own status or result, and not the answer: kept
  // out of the evidence. An order's status is evidence; the ticket's own is what came of it.
  for (const c of cols) {
    if (!free(c) || !typed(c)) continue;
    if (named(c, ANSWER_STRONG)) {
      give(
        c,
        "later",
        "named like the decision itself; kept out of the evidence in case it was recorded with the answer",
      );
    } else if (named(c, AFTERMATH) && c.words.every((w) => AFTERMATH.has(w) || CASE_WORDS.has(w))) {
      give(
        c,
        "later",
        "named like the case's own status or result; kept out of the evidence unless it was known when the case was faced",
      );
    }
  }

  // The group: an id-like column that repeats. Named for who or what a case belongs to it is a
  // strong guess; named only like an id it needs enough values to be a unit and not a category.
  const repeating = cols.filter((c) => {
    const p = c.profile;
    return (
      free(c) &&
      c.identifiers &&
      p.distinct < p.filled &&
      p.share >= 0.5 &&
      (p.type === "string" || p.type === "mixed" || (p.type === "number" && p.number?.integers))
    );
  });
  const groups = [
    ...repeating.filter((c) => named(c, GROUP_WORDS) && c.profile.distinct >= 5),
    ...repeating.filter(
      (c) =>
        !named(c, GROUP_WORDS) &&
        named(c, ID_WORDS) &&
        c.profile.distinct >= Math.max(10, Math.ceil(0.02 * rows)),
    ),
  ];
  const group = groups[0];
  if (group !== undefined) {
    const word = group.words.find((w) => GROUP_WORDS.has(w));
    give(
      group,
      "group",
      `repeats (${group.profile.distinct} values over ${rows} rows), named like ${
        word !== undefined ? `${/^[aeiou]/.test(word) ? "an" : "a"} ${word}` : "an id"
      }`,
    );
    const others = groups.slice(1).map((c) => `${c.profile.column} (${c.profile.distinct} values)`);
    if (others.length > 0) {
      notes.push(
        `${others.join(", ")} also repeat${others.length === 1 ? "s" : ""} and could be the group. The group is the unit whose cases share context and errors; when in doubt take the coarser one.`,
      );
    }
  } else {
    notes.push(
      'No group proposed. Without one every case counts as independent of every other. If cases share a customer, an account, a session or a template, name that column as "group" in map.json.',
    );
  }

  for (const c of cols) {
    if (!free(c)) continue;
    const p = c.profile;
    if (p.type === "mixed") give(c, "none", p.hint ?? "no one type reads every value");
    else if (p.type === "text") give(c, "text", holds(p, rows));
    else give(c, "input", holds(p, rows));
  }

  return {
    roles: cols.map((c) => taken.get(c.profile.column) as RoleProposal),
    ...(id !== undefined ? { id: id.profile.column } : {}),
    ...(time !== undefined ? { time: time.profile.column } : {}),
    ...(group !== undefined ? { group: group.profile.column } : {}),
    ...(answer !== undefined ? { answer: answer.profile.column } : {}),
    ...(answerTime !== undefined ? { answerTime: answerTime.profile.column } : {}),
    ...(decider !== undefined ? { decider: decider.profile.column } : {}),
    ...(note !== undefined ? { note: note.profile.column } : {}),
    notes,
  };
}
