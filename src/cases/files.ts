/**
 * The two files a person (or their agent) writes to onboard a decision: a map, which says how one
 * export's columns become cases, and a gate file, which says what is asked of a case and what
 * code does with the answer. Both are data in closed vocabularies. A model can draft either;
 * neither can carry code, an expression, a bypass or a claim about its own evidence, so a draft
 * can propose and only code and a person decide (invariants 1 and 2). These are the shapes;
 * `map.ts` and `gatefile.ts` validate and apply them. Design: `docs/design/cases.md`.
 */

import type { LabelRule } from "../ledger/labels.ts";
import type { FitClass } from "../ledger/sources.ts";
import type { Band } from "../recipes/digest.ts";
import type { Question } from "../types.ts";
import type { AnswerRoute, CaseSelection, CaseValue, Exposure } from "./case.ts";

export const MAP_SCHEMA = "ratchet.map/1";
export const GATE_SCHEMA = "ratchet.gate/1";

/**
 * How `ratchet init` marks text only a person can write (the question, a floor's reason). A file
 * that still holds a value starting with it parses, so a draft can be saved and checked, and is
 * refused by `validate`, `shadow --live` and `freeze`: a placeholder must never reach an oracle
 * or a lock.
 */
export const PLACEHOLDER = "TODO:";

/**
 * How a source value is read into a case input. `text` is free text a person or an outside
 * system wrote: it stays a string, and a gate file shows it as an untrusted span by default.
 * A `date` is stored as an ISO 8601 string; a value that does not parse as its type is an error
 * counted by column, and an empty one is `null`.
 */
export type ColumnType = "string" | "number" | "boolean" | "date" | "text";

export const COLUMN_TYPES: readonly ColumnType[] = ["string", "number", "boolean", "date", "text"];

/**
 * Where a value comes from in a source row: a CSV header, a top-level JSONL key, or for JSONL a
 * JSON Pointer when it starts with "/" (`/customer/plan`).
 */
export type Selector = string;

export interface MapColumn {
  readonly from: Selector;
  readonly type: ColumnType;
}

export interface MapAnswer {
  readonly from: Selector;
  /**
   * The source's vocabulary translated to the truth: `{"approved": true, "denied": false}` for a
   * judge question, option or level names for a pick or a rate. Matching is exact after trimming.
   */
  readonly values: Readonly<Record<string, boolean | string>>;
  /**
   * Values that are not an answer to this decision ("escalated", "duplicate", "not now"). The
   * case stays in the file, unanswered, with the raw value kept as an `unanswered` observation:
   * dropping it would turn a census into a census of the cases someone chose to answer. Counted
   * and reported. A value in neither list is an error, so a new status in the source never
   * becomes a silent gap.
   */
  readonly skip?: readonly string[];
  /**
   * Values `ratchet init` found in the export and would not guess a meaning for. A map that
   * still lists any is refused at ingest, naming them: each belongs in `values` or in `skip`,
   * and which is a person's call, because it decides what counts as an answer.
   */
  readonly unsorted?: readonly string[];
  readonly at?: Selector;
  /** The answers' origin in the source system, as `<channel>:<kind>[:<name>]`. */
  readonly source: string;
  readonly route: AnswerRoute;
  readonly exposed: Exposure;
  /** A column holding the person's reason, kept as the label's note. */
  readonly note?: Selector;
  /**
   * Who decided, when the export mixes people with rules, bots or classifiers. A row whose value
   * is not listed in `person` has no answer: the case stays in the file, and who ruled and what
   * they ruled are kept as observations (`decided_by`, `machine_answer`), because a machine's
   * ruling is a verdict and not the truth.
   */
  readonly by?: { readonly from: Selector; readonly person: readonly string[] };
}

export interface MapObservation {
  readonly property: string;
  readonly from: Selector;
  readonly type: ColumnType;
  readonly at?: Selector;
}

export interface MapFile {
  readonly schema: typeof MAP_SCHEMA;
  readonly task: string;
  readonly id: Selector;
  /**
   * When the decision was faced. Without it cases are undated: they cannot be placed in time, so
   * they are never fresh evidence, and they join the sealed side only by belonging to a group
   * that is already sealed.
   */
  readonly at?: Selector;
  readonly group?: Selector;
  readonly selection: CaseSelection;
  /** Case input name to source column. Only decision-time evidence belongs here. */
  readonly input: Readonly<Record<string, MapColumn>>;
  readonly answer?: MapAnswer;
  readonly observations?: readonly MapObservation[];
}

/** A case input shown as written. */
export interface FieldEntry {
  readonly name: string;
  readonly as: "field";
  readonly from: string;
  /**
   * Required to show a number or a date as a plain field, with the reason: comparisons are
   * computed in code, never by the model, so a raw amount or timestamp in the state is a waiver
   * someone signed, not a default.
   */
  readonly asWritten?: string;
}

/** A case input shown as an untrusted span: text from outside the system of record. */
export interface UntrustedEntry {
  readonly name: string;
  readonly as: "untrusted";
  readonly from: string;
  readonly maxChars?: number;
}

/**
 * A value computed in code from one or two case inputs, over `recipes/digest.ts`. Each keeps its
 * raw operand for floors. An operand that is `null` renders the digest as `unknown`.
 * - `band`: a number onto labelled bands.
 * - `compare`: a number against a limit (a constant or another input), stated in words.
 * - `days`: whole days from one date input to another; with `window`, compared against it.
 * - `present`: whether the input has a value.
 * - `same`: whether two inputs are equal.
 */
export type DigestEntry =
  | {
      readonly name: string;
      readonly as: "digest";
      readonly op: "band";
      readonly from: string;
      readonly bands: readonly Band[];
      readonly above: string;
    }
  | {
      readonly name: string;
      readonly as: "digest";
      readonly op: "compare";
      readonly from: string;
      readonly limit: number | { readonly from: string };
      readonly actual?: string;
      readonly limitName?: string;
      readonly unit?: string;
    }
  | {
      readonly name: string;
      readonly as: "digest";
      readonly op: "days";
      readonly from: string;
      readonly to: string;
      readonly window?: number;
      readonly actual?: string;
      readonly limitName?: string;
    }
  | { readonly name: string; readonly as: "digest"; readonly op: "present"; readonly from: string }
  | {
      readonly name: string;
      readonly as: "digest";
      readonly op: "same";
      readonly from: string;
      readonly to: string;
    };

export type EntrySpec = FieldEntry | UntrustedEntry | DigestEntry;

/** A closed predicate over one entry's raw value. Numeric tests on a non-number fail closed. */
export type FloorWhen =
  | { readonly op: "eq" | "ne"; readonly value: CaseValue }
  | { readonly op: "gt" | "gte" | "lt" | "lte"; readonly value: number }
  | { readonly op: "in"; readonly values: readonly CaseValue[] }
  | { readonly op: "missing" }
  | { readonly op: "matches"; readonly pattern: string; readonly flags?: string };

export interface FloorSpec {
  readonly id: string;
  /** The state entry the rule reads, by name. */
  readonly on: string;
  readonly when: FloorWhen;
  /** A floor only raises caution: there is no `act`, and a gate file has no bypasses. */
  readonly action: "review" | "refuse";
  readonly why: string;
}

export interface GateFilePolicy {
  readonly actAbove: number;
  readonly refuseBelow?: number;
  readonly goIsYes?: boolean;
}

export interface GateFilePlan {
  readonly confidence?: number;
  readonly maxErrors?: number;
  /** Acts one group may contribute to a planned or sealed sample. Default 1. */
  readonly maxPerGroup?: number;
  readonly adjudication?: LabelRule;
}

export interface GateFile {
  readonly schema: typeof GATE_SCHEMA;
  /** The gate id its ledger rows carry. */
  readonly id: string;
  /** The task whose cases this gate reads. */
  readonly task: string;
  /** One question with a stable id, in English. */
  readonly question: Question;
  readonly state: { readonly title?: string; readonly entries: readonly EntrySpec[] };
  readonly floors: readonly FloorSpec[];
  /** Can the action be undone? `false` puts a one-way-door floor on every case. */
  readonly reversible: boolean;
  readonly policy: GateFilePolicy;
  /** Accuracy promised on acts, in (0, 1). */
  readonly promise: number;
  readonly plan?: GateFilePlan;
  /** Trust classes a fit, a grade and the planned sample read. Default blind and census. */
  readonly labels?: { readonly sources?: readonly FitClass[] };
  /** The pinned model that answers. Needed to ask a live oracle; recorded on every row. */
  readonly model?: string;
  /** For people. Not part of the gate's identity. */
  readonly notes?: string;
}
