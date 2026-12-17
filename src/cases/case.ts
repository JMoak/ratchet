/**
 * Cases: decisions as they were faced, recorded before any gate asks about them.
 *
 * A gate earns the right to act from labelled rows, and most teams already hold the raw material:
 * past decisions with what was known at the time and what a person decided. A case is that
 * material in one shape, independent of any gate, model or rubric, so the same cases can be
 * replayed through any number of candidate gates and a later export appends to the same file.
 *
 * A case file is append-only JSON Lines, one event a line, of three kinds: a snapshot (the
 * decision-time evidence), an answer (what a person decided, and how it was obtained) and an
 * observation (something seen later). What an answer is worth is decided here, in code, from the
 * route it arrived by and whether the person had seen a model's suggestion: the file declares
 * facts and never names its own trust class. Design: `docs/design/cases.md`.
 */

import { parseSource, type TrustClass } from "../ledger/sources.ts";

export const CASE_SCHEMA = "ratchet.case/1";

/** A case input holds flat scalars only: nesting is flattened by the map that produced the case. */
export type CaseValue = string | number | boolean | null;

export type CaseInput = Readonly<Record<string, CaseValue>>;

/**
 * How a case came to be in the file, which is a different question from who answered it.
 * - `census`: every decision of the stated population in the period.
 * - `random`: a uniform draw from that population.
 * - `targeted`: chosen for a reason related to its content or its outcome (escalations, disputes,
 *   a hand-picked set of examples).
 * - `unknown`: nobody has said. Read as targeted: no bar is fitted on such rows.
 */
export type SelectionKind = "census" | "random" | "targeted" | "unknown";

export const SELECTION_KINDS: readonly SelectionKind[] = [
  "census",
  "random",
  "targeted",
  "unknown",
];

export interface CaseSelection {
  readonly kind: SelectionKind;
  /**
   * The population in words ("refund requests under $500 that reached tier 2, January to June
   * 2026"). A census of escalations is a census of escalations and of nothing else; reports
   * repeat this so a number is never read as covering more than its cases do.
   */
  readonly population?: string;
}

/** Fixed at ingest, whole groups at a time, before any gate exists: see `assignSplits`. */
export type CaseSplit = "dev" | "holdout";

interface CaseHead {
  readonly schema: typeof CASE_SCHEMA;
  /** The decision this case is an instance of, such as "refund.approve". */
  readonly task: string;
  /** The source's own id for the case, stable across exports. */
  readonly id: string;
}

export interface CaseSnapshot extends CaseHead {
  readonly kind: "snapshot";
  /** When the decision was faced (ISO 8601), from the source system; null when it is unknown. */
  readonly at: string | null;
  /** The evidence available at decision time, and nothing recorded after it. */
  readonly input: CaseInput;
  /**
   * The unit of independence: a customer, a session, a template. Cases of one group share
   * context and errors, so a planned or sealed sample takes at most a set number from each. A
   * case with no group counts as a group of its own, so leaving it out is a claim that the case
   * is independent of every other; `freeze` shows the person that claim before they approve.
   */
  readonly group?: string;
  readonly selection: CaseSelection;
  readonly split?: CaseSplit;
}

/**
 * How an answer was obtained.
 * - `direct`: the person decided the case as part of the work, explicitly.
 * - `review`: a person reviewed the snapshot afterwards.
 * - `inferred`: nobody recorded an answer; one was read off what happened next.
 * - `outcome`: a later consequence (a reversal, a chargeback) standing in for an answer.
 */
export type AnswerRoute = "direct" | "review" | "inferred" | "outcome";

export const ANSWER_ROUTES: readonly AnswerRoute[] = ["direct", "review", "inferred", "outcome"];

/** Had the person seen a model's or a rule's suggestion before answering? */
export type Exposure = boolean | "unknown";

export interface CaseAnswer extends CaseHead {
  readonly kind: "answer";
  /** When the answer was given; null when unknown. */
  readonly at: string | null;
  /** A boolean for a judge question, an option for a pick, a level for a rate. */
  readonly truth: boolean | string;
  /** Where the answer came from in the source system, as `<channel>:<kind>[:<name>]`. */
  readonly source: string;
  readonly route: AnswerRoute;
  readonly exposed: Exposure;
  readonly note?: string;
}

/**
 * Something observed after the decision: a revert, a test result, a reversal, another system's
 * own ruling. It nominates a case for review and is never a label: what happened next depends on
 * what was done, and a machine's ruling is a verdict, not the truth.
 */
export interface CaseObservation extends CaseHead {
  readonly kind: "observation";
  readonly at: string | null;
  readonly property: string;
  readonly value: CaseValue;
  readonly source: string;
}

export type CaseEvent = CaseSnapshot | CaseAnswer | CaseObservation;

/** One case with everything the file says about it, events in file order. */
export interface Case {
  readonly task: string;
  readonly id: string;
  readonly snapshot: CaseSnapshot;
  readonly answers: readonly CaseAnswer[];
  readonly observations: readonly CaseObservation[];
}

/** The trust classes an imported answer can earn. Never `unknown`: an import always has a source. */
export type AnswerClass = Extract<TrustClass, "blind" | "census" | "moment" | "consequence">;

/**
 * What an answer is worth, from how it was obtained. A review made without sight of a suggestion
 * is blind; a decision made in the course of the work without one is a census answer; anything a
 * person gave after seeing a suggestion, or with exposure unrecorded, is a moment label (counted,
 * never fitted on: anchoring is the default assumption, not the exception); an inferred answer or
 * an outcome is a consequence. Which cases are present is not decided here (`CaseSelection`).
 */
export function answerClass(a: Pick<CaseAnswer, "route" | "exposed">): AnswerClass {
  if (a.route === "inferred" || a.route === "outcome") return "consequence";
  if (a.exposed !== false) return "moment";
  return a.route === "review" ? "blind" : "census";
}

/**
 * The ledger source an answer's label is written with: `case:<kind>:<the answer's own source>`.
 * The kind is derived, so a file cannot describe itself into a better class, and every kind is in
 * the default registry (`sources.ts`), so an imported label is never unsourced (which would read
 * as trusted) and never unregistered.
 */
export function ledgerSource(a: Pick<CaseAnswer, "route" | "exposed" | "source">): string {
  const cls = answerClass(a);
  const kind = cls === "moment" ? "assisted" : cls === "consequence" ? a.route : cls;
  return `case:${kind}:${a.source}`;
}

const CLASS_RANK: Readonly<Record<AnswerClass, number>> = {
  consequence: 0,
  moment: 1,
  census: 2,
  blind: 3,
};

/**
 * A case's answers in the order their labels should be attached: weakest class first, file order
 * within a class. A row's latest label is the one every single-label reader reads, so the order
 * makes the best-founded answer the latest, and a consequence recorded after a person's decision
 * cannot hide it.
 */
export function labelOrder(answers: readonly CaseAnswer[]): CaseAnswer[] {
  return answers
    .map((a, i) => ({ a, i }))
    .sort((x, y) => CLASS_RANK[answerClass(x.a)] - CLASS_RANK[answerClass(y.a)] || x.i - y.i)
    .map((x) => x.a);
}

export const caseKey = (task: string, id: string): string => `${task}\u0000${id}`;

/** Thrown for a malformed event, a conflicting snapshot or an event with no snapshot. */
export class CaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CaseError";
  }
}

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

const isScalar = (x: unknown): x is CaseValue =>
  x === null ||
  typeof x === "string" ||
  typeof x === "boolean" ||
  (typeof x === "number" && Number.isFinite(x));

// Every Unicode line break, as the State builder counts them: a name or id that spans lines
// could start a line of its own in a rendering.
const LINE_BREAK = /[\r\n\v\f\u0085\u2028\u2029]/;

const singleLine = (s: string): boolean => s.trim() !== "" && !LINE_BREAK.test(s);

function text(row: Record<string, unknown>, key: string, where: string): string {
  const v = row[key];
  if (typeof v !== "string" || !singleLine(v)) {
    throw new CaseError(`${where}: "${key}" must be a non-empty single-line string`);
  }
  return v;
}

/**
 * ISO 8601 as a case file may hold it: a date, or a date and time with its zone. `Date.parse`
 * alone reads far more ("March 1 2026"), and reads a time with no zone in the machine's local
 * zone, so the same file would order its cases differently on two machines.
 */
const ISO_INSTANT =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function instantOrNull(row: Record<string, unknown>, key: string, where: string): string | null {
  const v = row[key];
  if (v === null) return null;
  if (typeof v !== "string" || !ISO_INSTANT.test(v) || !Number.isFinite(Date.parse(v))) {
    throw new CaseError(
      `${where}: "${key}" must be null or an ISO 8601 date, or date and time with its zone`,
    );
  }
  return v;
}

function exactKeys(
  row: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  where: string,
): void {
  for (const k of required) {
    if (!(k in row)) throw new CaseError(`${where}: missing "${k}"`);
  }
  for (const k of Object.keys(row)) {
    if (!required.includes(k) && !optional.includes(k)) {
      throw new CaseError(`${where}: unexpected key "${k}"`);
    }
  }
}

const HEAD = ["schema", "kind", "task", "id"] as const;

/**
 * One event, validated. Keys are exact: a case file is evidence, and a field nobody defined
 * (`verdict`, `label`, `trust`) is either a mistake or an attempt to say more than the contract
 * allows.
 */
export function parseCaseEvent(value: unknown, where = "case event"): CaseEvent {
  if (!isRecord(value)) throw new CaseError(`${where}: not an object`);
  if (value.schema !== CASE_SCHEMA) {
    throw new CaseError(`${where}: schema must be "${CASE_SCHEMA}"`);
  }
  const head = {
    schema: CASE_SCHEMA,
    task: text(value, "task", where),
    id: text(value, "id", where),
  } as const;
  switch (value.kind) {
    case "snapshot": {
      exactKeys(value, [...HEAD, "at", "input", "selection"], ["group", "split"], where);
      const input = value.input;
      if (!isRecord(input)) throw new CaseError(`${where}: "input" must be an object`);
      for (const [k, v] of Object.entries(input)) {
        if (!singleLine(k)) {
          throw new CaseError(
            `${where}: input key ${JSON.stringify(k)} must be a single-line name`,
          );
        }
        if (!isScalar(v)) {
          throw new CaseError(
            `${where}: input "${k}" must be a string, a finite number, a boolean or null`,
          );
        }
      }
      const selection = value.selection;
      if (!isRecord(selection)) throw new CaseError(`${where}: "selection" must be an object`);
      exactKeys(selection, ["kind"], ["population"], `${where} selection`);
      if (!(SELECTION_KINDS as readonly unknown[]).includes(selection.kind)) {
        throw new CaseError(
          `${where}: selection.kind must be one of ${SELECTION_KINDS.join(", ")}`,
        );
      }
      const split = value.split;
      if (split !== undefined && split !== "dev" && split !== "holdout") {
        throw new CaseError(`${where}: "split" must be "dev" or "holdout"`);
      }
      return {
        ...head,
        kind: "snapshot",
        at: instantOrNull(value, "at", where),
        input: input as CaseInput,
        ...(value.group !== undefined ? { group: text(value, "group", where) } : {}),
        selection: {
          kind: selection.kind as SelectionKind,
          ...(selection.population !== undefined
            ? { population: text(selection, "population", `${where} selection`) }
            : {}),
        },
        ...(split !== undefined ? { split } : {}),
      };
    }
    case "answer": {
      exactKeys(value, [...HEAD, "at", "truth", "source", "route", "exposed"], ["note"], where);
      const truth = value.truth;
      if (typeof truth !== "boolean" && (typeof truth !== "string" || truth === "")) {
        throw new CaseError(`${where}: "truth" must be a boolean or a non-empty string`);
      }
      if (!(ANSWER_ROUTES as readonly unknown[]).includes(value.route)) {
        throw new CaseError(`${where}: "route" must be one of ${ANSWER_ROUTES.join(", ")}`);
      }
      const exposed = value.exposed;
      if (exposed !== true && exposed !== false && exposed !== "unknown") {
        throw new CaseError(`${where}: "exposed" must be true, false or "unknown"`);
      }
      const source = text(value, "source", where);
      if (parseSource(source) === undefined) {
        throw new CaseError(`${where}: "source" must be <channel>:<kind>[:<name>]`);
      }
      if (value.note !== undefined && typeof value.note !== "string") {
        throw new CaseError(`${where}: "note" must be a string`);
      }
      return {
        ...head,
        kind: "answer",
        at: instantOrNull(value, "at", where),
        truth,
        source,
        route: value.route as AnswerRoute,
        exposed,
        ...(value.note !== undefined ? { note: value.note } : {}),
      };
    }
    case "observation": {
      exactKeys(value, [...HEAD, "at", "property", "value", "source"], [], where);
      if (!isScalar(value.value)) {
        throw new CaseError(
          `${where}: "value" must be a string, a finite number, a boolean or null`,
        );
      }
      return {
        ...head,
        kind: "observation",
        at: instantOrNull(value, "at", where),
        property: text(value, "property", where),
        value: value.value,
        source: text(value, "source", where),
      };
    }
    default:
      throw new CaseError(`${where}: "kind" must be snapshot, answer or observation`);
  }
}

/**
 * Every event of a case file, in file order. A malformed line is an error, not a skipped line:
 * the file is written by `ingest` and read as evidence, so a line that does not parse is fixed,
 * never read around. The error names up to five lines.
 */
export function parseCases(jsonl: string): CaseEvent[] {
  const events: CaseEvent[] = [];
  const problems: string[] = [];
  let bad = 0;
  for (const [i, line] of jsonl.split(/\r?\n/).entries()) {
    if (line.trim() === "") continue;
    try {
      events.push(parseCaseEvent(JSON.parse(line), `line ${i + 1}`));
    } catch (e) {
      bad++;
      if (problems.length < 5) {
        problems.push(e instanceof CaseError ? e.message : `line ${i + 1}: not JSON`);
      }
    }
  }
  if (bad > 0) {
    const more = bad > problems.length ? ` (and ${bad - problems.length} more)` : "";
    throw new CaseError(
      `${bad} malformed case line${bad === 1 ? "" : "s"}${more}: ${problems.join("; ")}`,
    );
  }
  return events;
}

const sortedInput = (input: CaseInput): CaseInput =>
  Object.fromEntries(
    Object.keys(input)
      .sort()
      .map((k) => [k, input[k] as CaseValue]),
  );

/** One event as its JSON line, keys in a fixed order (input keys as given). No trailing newline. */
export function serializeCase(e: CaseEvent): string {
  const head = { schema: e.schema, kind: e.kind, task: e.task, id: e.id };
  switch (e.kind) {
    case "snapshot":
      return JSON.stringify({
        ...head,
        at: e.at,
        ...(e.group !== undefined ? { group: e.group } : {}),
        selection: {
          kind: e.selection.kind,
          ...(e.selection.population !== undefined ? { population: e.selection.population } : {}),
        },
        ...(e.split !== undefined ? { split: e.split } : {}),
        input: e.input,
      });
    case "answer":
      return JSON.stringify({
        ...head,
        at: e.at,
        truth: e.truth,
        source: e.source,
        route: e.route,
        exposed: e.exposed,
        ...(e.note !== undefined ? { note: e.note } : {}),
      });
    case "observation":
      return JSON.stringify({
        ...head,
        at: e.at,
        property: e.property,
        value: e.value,
        source: e.source,
      });
  }
}

/**
 * An event's identity for de-duplication: its line with input keys sorted, and for a snapshot
 * without its split, which is assigned once and must not make a re-imported case look new.
 */
export function caseIdentity(e: CaseEvent): string {
  if (e.kind !== "snapshot") return serializeCase(e);
  const { split: _split, ...rest } = e;
  return serializeCase({ ...rest, input: sortedInput(e.input) });
}

/**
 * Events folded into cases, in the order their snapshots first appear. Re-importing an export is
 * idempotent: an event identical to one already read is dropped. A second snapshot that differs
 * is an error, never a replacement, because every row asked of the first would then describe
 * evidence the file no longer holds; so is an answer or observation whose case has no snapshot.
 */
export function foldCases(events: readonly CaseEvent[]): Case[] {
  interface Draft {
    task: string;
    id: string;
    snapshot?: CaseSnapshot;
    answers: CaseAnswer[];
    observations: CaseObservation[];
    seen: Set<string>;
  }
  const drafts = new Map<string, Draft>();
  const order: string[] = [];
  const conflicts: string[] = [];
  for (const e of events) {
    const key = caseKey(e.task, e.id);
    let d = drafts.get(key);
    if (d === undefined) {
      d = { task: e.task, id: e.id, answers: [], observations: [], seen: new Set() };
      drafts.set(key, d);
    }
    const identity = caseIdentity(e);
    if (d.seen.has(identity)) continue;
    d.seen.add(identity);
    if (e.kind === "snapshot") {
      if (d.snapshot !== undefined) conflicts.push(`${e.task}/${e.id}`);
      else {
        d.snapshot = e;
        order.push(key);
      }
    } else if (e.kind === "answer") d.answers.push(e);
    else d.observations.push(e);
  }
  if (conflicts.length > 0) {
    throw new CaseError(
      `${conflicts.length} case${conflicts.length === 1 ? " has" : "s have"} two different snapshots (${conflicts
        .slice(0, 5)
        .join(", ")}); a changed case needs a new id`,
    );
  }
  const orphans = [...drafts.values()].filter((d) => d.snapshot === undefined);
  if (orphans.length > 0) {
    throw new CaseError(
      `${orphans.length} case${orphans.length === 1 ? " has" : "s have"} answers or observations and no snapshot (${orphans
        .slice(0, 5)
        .map((d) => `${d.task}/${d.id}`)
        .join(", ")})`,
    );
  }
  // First-snapshot order, as documented: an answer that precedes its snapshot in the file must
  // not move its case ahead of cases whose snapshots came first.
  return order.map((key) => {
    const d = drafts.get(key) as Draft;
    return {
      task: d.task,
      id: d.id,
      snapshot: d.snapshot as CaseSnapshot,
      answers: d.answers,
      observations: d.observations,
    };
  });
}

/**
 * Oldest decision first, undated cases last, ties by id: the order cases are replayed in, so a
 * planned sample (the first eligible acts in ledger order) is fixed by when decisions were made
 * and never by anything about their answers.
 */
export function byDecisionTime(a: Case, b: Case): number {
  const ta = a.snapshot.at === null ? Number.POSITIVE_INFINITY : Date.parse(a.snapshot.at);
  const tb = b.snapshot.at === null ? Number.POSITIVE_INFINITY : Date.parse(b.snapshot.at);
  if (ta !== tb) return ta < tb ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
