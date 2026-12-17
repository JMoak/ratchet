import { floorFor } from "../floors.ts";
import type { TrustClass } from "../ledger/sources.ts";
import type { State, StateEntry } from "../state.ts";
import { type Action, moreCautious, type Question } from "../types.ts";
import { answerClass, type Case, labelOrder } from "./case.ts";
import { type GateFile, PLACEHOLDER } from "./files.ts";
import type { CompiledGate } from "./gatefile.ts";

export interface FloorFinding {
  readonly id: string;
  readonly action: "review" | "refuse";
  readonly fired: number;
  readonly answered: number;
  /** Counts by option, level or boolean (the keys "true" and "false"). */
  readonly answers: Readonly<Record<string, number>>;
}

export interface EntryFinding {
  readonly name: string;
  readonly answered: number;
  readonly filled: number;
  /** Cases predicted correctly from the other cases with this same rendered entry. */
  readonly predicted: number;
  readonly predictive: boolean;
  /** Outcome on which this entry is almost exclusively filled, if any. */
  readonly filledOnlyFor?: string;
}

export interface GateValidation {
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly floors: readonly FloorFinding[];
  readonly entries: readonly EntryFinding[];
  readonly cases: number;
  readonly projected: number;
  readonly projectionErrors: number;
  readonly invalidTruths: number;
  readonly oracleCases: number;
  readonly withoutGroup: number;
  readonly missingInputs: readonly string[];
  readonly unusedInputs: readonly string[];
  readonly rendered: readonly { readonly id: string; readonly text: string }[];
}

type Counts = Map<string, number>;

/**
 * Where a gate file still holds text `ratchet init` left for a person (the question, a criterion,
 * a floor's reason). A draft with a placeholder parses, so it can be saved and checked; it is an
 * error here, and so never reaches an oracle or a lock.
 */
export function placeholders(file: GateFile): string[] {
  const held = (x: unknown): boolean =>
    typeof x === "string" && x.trimStart().startsWith(PLACEHOLDER);
  const found: string[] = [];
  const q = file.question;
  if (held(q.prompt)) found.push("question.prompt");
  if (q.kind !== "rate" && q.criteria !== undefined) {
    for (const [key, text] of Object.entries(q.criteria)) {
      if (held(text)) found.push(`question.criteria.${key}`);
    }
  }
  for (const floor of file.floors) if (held(floor.why)) found.push(`floor "${floor.id}" why`);
  return found;
}

function increment(counts: Counts, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function fits(q: Question, truth: string | boolean): boolean {
  if (q.kind === "judge") return typeof truth === "boolean";
  return typeof truth === "string" && (q.kind === "pick" ? q.options : q.levels).includes(truth);
}

/** Leave one case out. Its class must still win outright, so singletons and ties earn nothing. */
function predicted(counts: Counts): number {
  let first = 0;
  let second = 0;
  for (const n of counts.values()) {
    if (n > first) {
      second = first;
      first = n;
    } else if (n > second) second = n;
  }
  return first - 1 > second ? first : 0;
}

class EntryCounts {
  private readonly values = new Map<string, Counts>();
  private readonly filledBy: Counts = new Map();
  private filled = 0;

  add(entry: StateEntry, answer: string): void {
    const counts = this.values.get(entry.rendered) ?? new Map<string, number>();
    increment(counts, answer);
    this.values.set(entry.rendered, counts);
    const raw = entry.raw !== undefined ? entry.raw : entry.value;
    if (raw !== null && raw !== "") {
      this.filled++;
      increment(this.filledBy, answer);
    }
  }

  finding(name: string, totals: Counts, answered: number): EntryFinding {
    let correct = 0;
    for (const counts of this.values.values()) correct += predicted(counts);
    const predictive =
      answered >= 30 && correct >= 0.95 * answered && correct > Math.max(...totals.values());
    const result = { name, answered, filled: this.filled, predicted: correct, predictive };
    if (this.filled >= 5) {
      for (const [answer, n] of this.filledBy) {
        const total = totals.get(answer) as number;
        const other = answered - total;
        if (other >= 5 && n >= 0.95 * this.filled && n / total >= 2 * ((this.filled - n) / other)) {
          return { ...result, filledOnlyFor: answer };
        }
      }
    }
    return result;
  }
}

/**
 * Describe development cases only. One vote per case, strongest admitted class first, latest
 * within class (labelOrder). These are diagnostics, never a fit or a qualification sample.
 *
 * Flag an entry that predicts at least 95% of 30 or more answers by leave-one-out majority,
 * beating the best constant answer. Check presence separately: at least 5 filled, at least 95%
 * of them on one outcome, with at least 5 other cases and twice the fill rate on that outcome.
 * The rate comparison keeps a heavily skewed class distribution from flagging every column.
 */
export function validateGate(
  compiled: CompiledGate,
  cases: readonly Case[],
  options: { readonly render?: number } = {},
): GateValidation {
  const { file, spec, sources, inputs } = compiled;
  const admitted = new Set<TrustClass>(sources);
  const errors: string[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  const projectionExamples: string[] = [];
  const truthExamples: string[] = [];
  const rendered: { id: string; text: string }[] = [];
  const totals: Counts = new Map();
  const entries = new Map(file.state.entries.map((e) => [e.name, new EntryCounts()]));
  const rules = (spec.floors ?? []).map((rule, i) => ({
    rule,
    id: file.floors[i]?.id ?? "oneWayDoor",
    action: file.floors[i]?.action ?? "review",
    fired: 0,
    answered: 0,
    answers: new Map<string, number>(),
  }));
  let count = 0;
  let withoutGroup = 0;
  let projectionErrors = 0;
  let invalidTruths = 0;
  let oracleCases = 0;
  let answered = 0;

  for (const c of cases) {
    if (c.task !== file.task || c.snapshot.split === "holdout") continue;
    count++;
    if (c.snapshot.group === undefined) withoutGroup++;
    for (const key of Object.keys(c.snapshot.input)) seen.add(key);
    for (const a of c.answers) {
      if (!fits(file.question, a.truth)) {
        invalidTruths++;
        if (truthExamples.length < 5) truthExamples.push(`${c.id} (${JSON.stringify(a.truth)})`);
      }
    }

    let state: State;
    try {
      state = compiled.project(c.snapshot.input);
    } catch (e) {
      projectionErrors++;
      if (projectionExamples.length < 5)
        projectionExamples.push(`${c.id}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    if (rendered.length < (options.render ?? 0)) rendered.push({ id: c.id, text: state.text });

    const latest = labelOrder(c.answers).findLast((a) => admitted.has(answerClass(a)));
    const answer = latest && fits(file.question, latest.truth) ? String(latest.truth) : undefined;
    if (answer !== undefined) {
      answered++;
      increment(totals, answer);
      for (const entry of state.fields) entries.get(entry.name)?.add(entry, answer);
    }

    // Evaluate separately so two overlapping floors each get credit, but skip a call only
    // once. As in Engine, a review floor still permits a soft refusal under refuseBelow.
    let floor: Action = "act";
    for (const f of rules) {
      const action = floorFor([f.rule], state, file.question);
      if (action === "act") continue;
      floor = moreCautious(floor, action);
      f.fired++;
      if (answer !== undefined) {
        f.answered++;
        increment(f.answers, answer);
      }
    }
    if (floor === "act" || (floor === "review" && file.policy.refuseBelow !== undefined))
      oracleCases++;
  }

  const missingInputs = inputs.filter((k) => !seen.has(k));
  const unusedInputs = [...seen].filter((k) => !inputs.includes(k)).sort();
  for (const where of placeholders(file)) {
    errors.push(
      `${where} still holds the placeholder ratchet init wrote ("${PLACEHOLDER} ..."); it is a person's to write.`,
    );
  }
  if (count === 0) errors.push(`No development cases for task "${file.task}".`);
  for (const key of missingInputs) errors.push(`No case has input "${key}".`);
  if (projectionErrors)
    errors.push(
      `Projection failed for ${projectionErrors} of ${count} cases. ${projectionExamples.join("; ")}`,
    );
  if (invalidTruths) {
    const expected =
      file.question.kind === "judge"
        ? "a boolean"
        : file.question.kind === "pick"
          ? "an option"
          : "a level";
    errors.push(
      `${invalidTruths} invalid answers. Expected ${expected} for ${file.question.kind}. ${truthExamples.join(", ")}`,
    );
  }

  const floors = rules.map(({ id, action, fired, answered, answers }) => {
    if (fired === 0) warnings.push(`Floor "${id}" never fires.`);
    if (file.question.kind === "judge") {
      const acted = answers.get(String(file.policy.goIsYes ?? true)) ?? 0;
      if (acted > answered / 2)
        warnings.push(
          `Floor "${id}" fires where people mostly acted (${acted} of ${answered} answers).`,
        );
    }
    return { id, action, fired, answered, answers: Object.fromEntries(answers) };
  });
  const findings = [...entries].map(([name, counts]) => {
    const entry = counts.finding(name, totals, answered);
    if (entry.predictive)
      warnings.push(
        `Entry "${name}" alone predicts ${entry.predicted} of ${answered} answers. Check it was known at decision time.`,
      );
    if (entry.filledOnlyFor !== undefined)
      warnings.push(
        `Entry "${name}" is filled almost only for ${JSON.stringify(entry.filledOnlyFor)}. Check when it was recorded.`,
      );
    return entry;
  });

  return {
    errors,
    warnings,
    floors,
    entries: findings,
    cases: count,
    projected: count - projectionErrors,
    projectionErrors,
    invalidTruths,
    oracleCases,
    withoutGroup,
    missingInputs,
    unusedInputs,
    rendered,
  };
}
