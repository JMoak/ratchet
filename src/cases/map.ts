/** A map says which facts were available when a decision was faced. Everything later stays out. */
import { isDeepStrictEqual } from "node:util";
import { parseSource } from "../ledger/sources.ts";
import {
  ANSWER_ROUTES,
  type AnswerClass,
  type AnswerRoute,
  answerClass,
  CASE_SCHEMA,
  CaseError,
  type CaseEvent,
  type CaseSelection,
  type CaseValue,
  SELECTION_KINDS,
} from "./case.ts";
import { COLUMN_TYPES, type ColumnType, MAP_SCHEMA, type MapFile, type Selector } from "./files.ts";
import { type ExportRow, type ExportTable, select, selectorPath } from "./read.ts";

const singleLine = (s: unknown): s is string =>
  typeof s === "string" && s.trim() !== "" && !/[\r\n\v\f\u0085\u2028\u2029]/.test(s);

const record = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

function invalid(problems: string[]): never {
  throw new CaseError(`Invalid map:\n${problems.map((s) => `- ${s}`).join("\n")}`);
}

/** Check the entire draft at once. In particular a plausible-looking typo must never turn
 * a declaration about provenance into a default, or an observation into evidence. */
export function parseMapFile(value: unknown): MapFile {
  const problems: string[] = [];
  const inputs = new Map<string, string>();
  const later = new Set<string>();

  function object(
    x: unknown,
    where: string,
    required: string[],
    optional: string[] = [],
  ): x is Record<string, unknown> {
    if (!record(x)) {
      problems.push(`${where} must be an object`);
      return false;
    }
    for (const k of required) {
      if (!Object.hasOwn(x, k)) problems.push(`${where} is missing "${k}"`);
    }
    for (const k of Object.keys(x)) {
      if (!required.includes(k) && !optional.includes(k))
        problems.push(`${where}: unexpected key "${k}"`);
    }
    return true;
  }
  function name(x: unknown, where: string): x is string {
    if (singleLine(x)) return true;
    problems.push(`${where} must be a non-empty single-line string`);
    return false;
  }
  function oneOf(x: unknown, where: string, allowed: readonly unknown[]) {
    if (!allowed.includes(x)) problems.push(`${where} must be one of ${allowed.join(", ")}`);
  }
  function after(x: unknown, where: string) {
    if (name(x, where)) later.add(x);
  }
  function vocabulary(x: unknown, where: string, allowEmpty: boolean): string[] {
    if (!Array.isArray(x)) {
      problems.push(`${where} must be an array of strings`);
      return [];
    }
    const words = new Set<string>();
    for (const [i, word] of x.entries()) {
      if (typeof word !== "string" || (!allowEmpty && !word) || word !== word.trim()) {
        problems.push(`${where}[${i}] must be a ${allowEmpty ? "" : "non-empty "}trimmed string`);
      } else if (words.has(word)) problems.push(`${where} repeats ${JSON.stringify(word)}`);
      else words.add(word);
    }
    return [...words];
  }

  if (
    !object(
      value,
      "map",
      ["schema", "task", "id", "selection", "input"],
      ["at", "group", "answer", "observations"],
    )
  ) {
    return invalid(problems);
  }
  if (value.schema !== MAP_SCHEMA) problems.push(`schema must be "${MAP_SCHEMA}"`);
  name(value.task, "task");
  name(value.id, "id");
  if ("at" in value) name(value.at, "at");
  if ("group" in value) name(value.group, "group");
  const selection = value.selection;
  if (object(selection, "selection", ["kind"], ["population"])) {
    oneOf(selection.kind, "selection.kind", SELECTION_KINDS);
    if ("population" in selection) name(selection.population, "selection.population");
  }
  if (!record(value.input)) problems.push("input must be an object");
  else
    for (const [key, col] of Object.entries(value.input)) {
      const where = `input.${key}`;
      name(key, "input name");
      if (object(col, where, ["from", "type"])) {
        if (name(col.from, `${where}.from`)) inputs.set(where, col.from);
        oneOf(col.type, `${where}.type`, COLUMN_TYPES);
      }
    }

  const a = value.answer;
  if (
    "answer" in value &&
    object(
      a,
      "answer",
      ["from", "values", "source", "route", "exposed"],
      ["skip", "unsorted", "at", "note", "by"],
    )
  ) {
    after(a.from, "answer.from");
    if ("at" in a) after(a.at, "answer.at");
    if ("note" in a) after(a.note, "answer.note");
    if (name(a.source, "answer.source") && !parseSource(a.source)) {
      problems.push("answer.source must be <channel>:<kind>[:<name>]");
    }
    oneOf(a.route, "answer.route", ANSWER_ROUTES);
    oneOf(a.exposed, "answer.exposed", [true, false, "unknown"]);
    if ("by" in a && object(a.by, "answer.by", ["from", "person"])) {
      after(a.by.from, "answer.by.from");
      vocabulary(a.by.person, "answer.by.person", false);
    }
    const skip = new Set("skip" in a ? vocabulary(a.skip, "answer.skip", true) : []);
    // A draft may still hold values nobody has sorted; it parses, so it can be saved and
    // checked, and `applyMap` refuses it. Until they are sorted the value map may be empty.
    const unsorted = new Set(
      "unsorted" in a ? vocabulary(a.unsorted, "answer.unsorted", true) : [],
    );
    for (const word of unsorted) {
      if (skip.has(word))
        problems.push(`${JSON.stringify(word)} occurs in both answer.unsorted and answer.skip`);
    }
    if (!record(a.values) || (!Object.keys(a.values).length && !unsorted.size)) {
      problems.push("answer.values must be a non-empty object");
    } else
      for (const [key, truth] of Object.entries(a.values)) {
        if (key.trim() !== key)
          problems.push(`answer.values key ${JSON.stringify(key)} must be trimmed`);
        if (skip.has(key))
          problems.push(`${JSON.stringify(key)} occurs in both answer.values and answer.skip`);
        if (unsorted.has(key))
          problems.push(`${JSON.stringify(key)} occurs in both answer.values and answer.unsorted`);
        if (typeof truth !== "boolean" && (typeof truth !== "string" || !truth.trim())) {
          problems.push(
            `answer.values[${JSON.stringify(key)}] must be a boolean or a non-empty string`,
          );
        }
      }
  }

  if ("observations" in value) {
    if (!Array.isArray(value.observations)) problems.push("observations must be an array");
    else
      for (const [i, obs] of value.observations.entries()) {
        const where = `observations[${i}]`;
        if (object(obs, where, ["property", "from", "type"], ["at"])) {
          name(obs.property, `${where}.property`);
          after(obs.from, `${where}.from`);
          oneOf(obs.type, `${where}.type`, COLUMN_TYPES);
          if ("at" in obs) after(obs.at, `${where}.at`);
        }
      }
  }
  for (const [where, from] of inputs) {
    if (later.has(from))
      problems.push(`${where} cannot read answer or observation column "${from}"`);
  }
  if (problems.length) invalid(problems);
  return value as unknown as MapFile;
}

// A top-level JSON key and its pointer can name the very same evidence. Only the export
// format resolves that alias: in CSV, "decision" and "/decision" are distinct headers.
function bind(table: ExportTable, map: MapFile) {
  const a = map.answer;
  const later = [
    a?.from,
    a?.at,
    a?.note,
    a?.by?.from,
    ...(map.observations ?? []).flatMap((o) => [o.from, o.at]),
  ];
  const inputs = Object.values(map.input).map((c) => c.from);
  const paths = new Map<Selector, string[]>();
  const problems: string[] = [];
  for (const col of new Set([map.id, map.at, map.group, ...inputs, ...later])) {
    if (col === undefined) continue;
    try {
      const path = selectorPath(table.format, col);
      paths.set(col, path);
      const exists =
        table.format === "csv"
          ? table.columns.includes(col)
          : table.rows.some((row) => select(row, path) !== undefined);
      if (!exists) problems.push(`selector ${JSON.stringify(col)} names nothing in the export`);
    } catch (e) {
      if (!(e instanceof CaseError)) throw e;
      problems.push(e.message);
    }
  }
  const forbidden = new Set(
    later.flatMap((col) => (col && paths.has(col) ? [JSON.stringify(paths.get(col))] : [])),
  );
  for (const col of inputs) {
    if (forbidden.has(JSON.stringify(paths.get(col)))) {
      problems.push(`input selector "${col}" names an answer or observation column`);
    }
  }
  if (problems.length) invalid(problems);
  return (row: ExportRow, col: Selector) => select(row, paths.get(col) as string[]);
}

/** Date.parse accepts local times and normalises impossible calendar days. Validate the
 * calendar separately and supply the zone explicitly, so the importing machine has no vote.
 * A space between the date and the time is read as the "T" (`2026-01-05 10:22:00`): it is how
 * SQL dumps and most spreadsheet exports write a timestamp, and refusing it would turn away the
 * files this exists to read. */
function iso(raw: string, assumeUtc: () => void): string | undefined {
  const s = raw.replace(/^(\d{4}-\d\d-\d\d) (?=\d)/, "$1T");
  const m =
    /^(\d{4}-\d\d-\d\d)(?:T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.\d+)?)?(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/i.exec(
      s,
    );
  if (!m) return undefined;
  const date = new Date(m[1] as string);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== m[1])
    return undefined;
  if (!m[2]) return date.toISOString();
  if (!m[5]) assumeUtc();
  // An offset the engine cannot read (some reject "+0100" without its colon) is a bad date,
  // not a crash.
  const instant = new Date(m[5] ? s : `${s}Z`);
  return Number.isFinite(instant.getTime()) ? instant.toISOString() : undefined;
}

function convert(raw: unknown, type: ColumnType, assumeUtc: () => void): CaseValue | undefined {
  if (raw === null || raw === undefined || (typeof raw === "string" && !raw.trim())) return null;
  switch (type) {
    case "string":
    case "text":
      return typeof raw === "string" ? raw : undefined;
    case "number": {
      if (typeof raw !== "number" && typeof raw !== "string") return undefined;
      const n = Number(raw);
      return Number.isFinite(n) ? n : undefined;
    }
    case "boolean": {
      if (typeof raw === "boolean") return raw;
      if (typeof raw !== "string" && typeof raw !== "number") return undefined;
      const s = String(raw).trim().toLowerCase();
      if (["true", "yes", "y", "1"].includes(s)) return true;
      if (["false", "no", "n", "0"].includes(s)) return false;
      return undefined;
    }
    case "date":
      return typeof raw === "string" ? iso(raw.trim(), assumeUtc) : undefined;
  }
}

export interface RowProblem {
  readonly column: Selector;
  readonly reason: string;
  readonly count: number;
  /** Up to five affected ids, or physical line numbers when the id itself was unreadable. */
  readonly ids: readonly string[];
}

export interface MapSummary {
  readonly rows: number;
  readonly cases: number;
  readonly duplicates: number;
  readonly groups: number;
  readonly undated: number;
  readonly earliest: string | null;
  readonly latest: string | null;
  readonly assumedUtc: number;
  readonly selection: CaseSelection;
  readonly answers: number;
  readonly byClass: Readonly<Record<AnswerClass, number>>;
  readonly byRoute: Readonly<Record<AnswerRoute, number>>;
  /** Eligible by provenance, before the sealed split is taken out. */
  readonly eligible: number;
  readonly unanswered: {
    readonly skipped: number;
    readonly machine: number;
    readonly noAnswer: number;
  };
  readonly rejected: number;
  readonly problems: readonly RowProblem[];
  readonly parsedOnly: boolean;
}

export interface MapOptions {
  readonly skipInvalid?: boolean;
}

export interface MapResult {
  readonly events: readonly CaseEvent[];
  readonly summary: MapSummary;
}

export function rejectionTable(problems: readonly RowProblem[]): string {
  return [
    "column | reason | rows | first ids",
    ...problems.map(
      (p) =>
        `${p.column} | ${p.reason} | ${p.count} | ${p.ids.map((id) => JSON.stringify(id)).join(", ")}`,
    ),
  ].join("\n");
}

type Read = ReturnType<typeof bind>;
type Reason = keyof MapSummary["unanswered"];

/** Construct each row in isolation. A bad observation invalidates the snapshot and answer
 * too, and multiple uses of one source cell count only once for the same problem. */
function mapRow(row: ExportRow, map: MapFile, read: Read) {
  const events: CaseEvent[] = [];
  const errors = new Map<string, { column: string; reason: string }>();
  const utc = new Set<Selector>();
  function reject(column: Selector, reason: string) {
    errors.set(JSON.stringify([column, reason]), { column, reason });
  }
  function identifier(col: Selector, required: boolean) {
    const raw = read(row, col);
    if (singleLine(raw)) return raw;
    if (Number.isSafeInteger(raw)) return String(raw);
    if (required || (raw != null && !(typeof raw === "string" && !raw.trim()))) {
      reject(col, required ? "missing or invalid id" : "invalid group");
    }
    return undefined;
  }
  function cell(col: Selector, type: ColumnType): CaseValue {
    const value = convert(read(row, col), type, () => utc.add(col));
    if (value === undefined) reject(col, `invalid ${type}`);
    return value ?? null;
  }
  const time = (col?: Selector) =>
    col === undefined ? null : (cell(col, "date") as string | null);
  function scalar(col: Selector) {
    const v = read(row, col);
    if (v == null) return null;
    if (
      typeof v === "string" ||
      typeof v === "boolean" ||
      (typeof v === "number" && Number.isFinite(v))
    )
      return v;
    reject(col, "expected a scalar");
    return null;
  }

  const id = identifier(map.id, true);
  const group = map.group === undefined ? undefined : identifier(map.group, false);
  const head = { schema: CASE_SCHEMA, task: map.task, id: id ?? "" } as const;
  const at = time(map.at);
  const input = Object.fromEntries(
    Object.entries(map.input).map(([key, c]) => [key, cell(c.from, c.type)]),
  );
  events.push({
    ...head,
    kind: "snapshot",
    at,
    ...(group !== undefined ? { group } : {}),
    selection: map.selection,
    input,
  });
  function observe(property: string, value: CaseValue, at: string | null, source: string) {
    events.push({ ...head, kind: "observation", property, value, at, source });
  }

  const a = map.answer;
  let unanswered: Reason | undefined;
  if (!a) unanswered = "noAnswer";
  else {
    const raw = scalar(a.from);
    const key = String(raw ?? "").trim();
    const when = time(a.at);
    const note = a.note === undefined ? null : (cell(a.note, "text") as string | null);
    const who = a.by ? scalar(a.by.from) : null;
    const machine = a.by && !a.by.person.includes(String(who ?? "").trim());
    const skipped = a.skip?.includes(key);
    if (!skipped && !Object.hasOwn(a.values, key)) reject(a.from, "unmapped answer");
    if (machine) {
      observe("decided_by", who, when, a.source);
      observe("machine_answer", raw, when, a.source);
      unanswered = "machine";
    }
    if (skipped) {
      observe("unanswered", raw, when, a.source);
      unanswered = "skipped";
    } else if (!machine && Object.hasOwn(a.values, key)) {
      events.push({
        ...head,
        kind: "answer",
        at: when,
        truth: a.values[key] as boolean | string,
        source: a.source,
        route: a.route,
        exposed: a.exposed,
        ...(note !== null ? { note } : {}),
      });
    }
  }
  for (const o of map.observations ?? []) {
    observe(o.property, cell(o.from, o.type), time(o.at), `export:column:${o.from}`);
  }
  return { id, group, at, events, errors, unanswered, assumedUtc: utc.size };
}

/** Reject the whole export by default: dropping even a few unreadable decisions can change
 * which population a census describes. Conflicting ids are ambiguous even with skipInvalid. */
export function applyMap(table: ExportTable, map: MapFile, options: MapOptions = {}): MapResult {
  const read = bind(table, parseMapFile(map));
  const unsorted = map.answer?.unsorted ?? [];
  if (unsorted.length > 0) {
    throw new CaseError(
      `the map still lists ${unsorted.length} unsorted answer value${unsorted.length === 1 ? "" : "s"} (${unsorted
        .map((v) => JSON.stringify(v))
        .join(
          ", ",
        )}). Move each to answer.values (it is an answer, and which) or to answer.skip (it is not an answer to this decision): that choice decides what counts as a label, so it is a person's.`,
    );
  }
  const by = map.answer?.by;
  if (by !== undefined && by.person.length === 0) {
    throw new CaseError(
      `answer.by.person is empty, so every row would count as decided by a rule or a bot and none would give an answer. List the values of "${by.from}" that are people, or delete answer.by if a person decided every row: who is a person decides which rows are labels, so it is a person's to say.`,
    );
  }
  const events: CaseEvent[] = [];
  const seen = new Map<string, ExportRow>();
  const groups = new Set<string>();
  const failures = new Map<
    string,
    { column: string; reason: string; count: number; ids: string[] }
  >();
  const byClass = { blind: 0, census: 0, moment: 0, consequence: 0 };
  const byRoute = { direct: 0, review: 0, inferred: 0, outcome: 0 };
  const unanswered = { skipped: 0, machine: 0, noAnswer: 0 };
  let earliest: string | null = null;
  let latest: string | null = null;
  let cases = 0;
  let answers = 0;
  let undated = 0;
  let assumedUtc = 0;
  let rejected = 0;
  let duplicates = 0;
  for (const row of table.rows) {
    const result = mapRow(row, map, read);
    const { id, at, group, errors } = result;
    if (id !== undefined) {
      const previous = seen.get(id);
      if (previous && !isDeepStrictEqual(previous.values, row.values)) {
        throw new CaseError(
          `id ${JSON.stringify(id)} has different content on lines ${previous.line} and ${row.line}`,
        );
      }
      if (previous && !errors.size) {
        duplicates++;
        continue;
      }
      seen.set(id, row);
    }
    if (errors.size) {
      rejected++;
      for (const [key, problem] of errors) {
        const entry = failures.get(key) ?? { ...problem, count: 0, ids: [] as string[] };
        entry.count++;
        if (entry.ids.length < 5) entry.ids.push(id ?? `line ${row.line}`);
        failures.set(key, entry);
      }
      continue;
    }
    cases++;
    if (group !== undefined) groups.add(group);
    if (at === null) undated++;
    else {
      if (earliest === null || Date.parse(at) < Date.parse(earliest)) earliest = at;
      if (latest === null || Date.parse(at) > Date.parse(latest)) latest = at;
    }
    assumedUtc += result.assumedUtc;
    if (result.unanswered) unanswered[result.unanswered]++;
    for (const e of result.events) {
      events.push(e);
      if (e.kind !== "answer") continue;
      answers++;
      byClass[answerClass(e)]++;
      byRoute[e.route]++;
    }
  }
  const problems = [...failures.values()];
  if (rejected && !options.skipInvalid) {
    throw new CaseError(
      `${rejected} of ${table.rows.length} rows rejected. Nothing imported.\n${rejectionTable(problems)}\nFix the export or use --skip-invalid to import only the rows that parsed.`,
    );
  }
  const selection = map.selection;
  const eligible =
    selection.kind === "census" || selection.kind === "random" ? byClass.blind + byClass.census : 0;
  return {
    events,
    summary: {
      rows: table.rows.length,
      cases,
      duplicates,
      groups: groups.size,
      undated,
      earliest,
      latest,
      assumedUtc,
      selection,
      answers,
      byClass,
      byRoute,
      eligible,
      unanswered,
      rejected,
      problems,
      parsedOnly: rejected > 0,
    },
  };
}
