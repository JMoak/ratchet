import { Engine } from "../engine.ts";
import { isUnselected, modelFamily } from "../ledger/calibration.ts";
import type { BorrowedVia } from "../ledger/evidence.ts";
import {
  type DecisionRecord,
  decisionRows,
  hashQuestion,
  hashState,
  type Ledger,
  settledWithoutAnswer,
} from "../ledger/ledger.ts";
import { isHistory, isHoldout } from "../ledger/origin.ts";
import { leadMatches, truthFits } from "../ledger/truth.ts";
import type { Oracle, Verdict } from "../types.ts";
import type { GateFile } from "./files.ts";
import { hashGateFile, parseGateFile } from "./gatefile.ts";
import { type CaseStage, DEFAULT_DAILY_BUDGET_USD } from "./run.ts";

export interface RefereeOptions {
  readonly gate: GateFile;
  readonly ledger: Ledger;
  /** Requested id. A provider may record a more specific, dated pin. */
  readonly model: string;
  /** Omit for a read-only preview. A factory runs only after the family check. */
  readonly oracle?: Oracle | (() => Oracle);
  readonly dailyBudgetUsd?: number;
  readonly limit?: number;
}

export interface RefereeReadout {
  readonly pairs: number;
  readonly differ: number;
  /** One bound per actual model pair, even when the gate changed pins under one rubric. */
  readonly disagreements: readonly {
    readonly kind: "borrowed";
    readonly via: Extract<BorrowedVia, { type: "disagreement" }>;
    readonly at: string;
  }[];
  /** Agreement with recorded answers, which can themselves be wrong. */
  readonly table: {
    readonly both: number;
    readonly gateOnly: number;
    readonly refereeOnly: number;
    readonly neither: number;
  };
}

export interface RefereeResult extends RefereeReadout {
  readonly dryRun: boolean;
  readonly stages: Readonly<Record<CaseStage, { asked: number; already: number }>>;
  readonly asked: number;
  readonly failedOpen: number;
  readonly cost: number;
  readonly stoppedAtBudget: boolean;
  readonly stoppedAtLimit: boolean;
}

type Original = DecisionRecord & { readonly state: string };
interface Pair {
  readonly original: Original;
  readonly second: DecisionRecord;
  readonly models: readonly [string, string];
}

const answered = (r: DecisionRecord) => !r.failedOpen && !r.combined && !settledWithoutAnswer(r);
const lead = (v: Verdict) =>
  v.kind === "judge" ? v.pYes >= 0.5 : v.kind === "pick" ? v.choice : v.level;
const disagree = (a: DecisionRecord, b: DecisionRecord) => !leadMatches(b.verdict, lead(a.verdict));

/** Some older labels kept only correctness. That still settles a binary answer, but a
 * different option on a many-way question need not be the right one. */
function matchesRecord(original: DecisionRecord, second: DecisionRecord): boolean | undefined {
  const o = original.outcome;
  if (!o) return undefined;
  if (o.truth !== undefined) return leadMatches(second.verdict, o.truth);
  if (!disagree(original, second)) return o.correct;
  return original.verdict.kind === "judge" || o.correct ? !o.correct : undefined;
}

const stageOf = (r: DecisionRecord): CaseStage =>
  isHoldout(r) ? "holdout" : isHistory(r) ? "development" : "prospective";

const requestedTag = "referee-model:";
const primaryTag = "primary-model:";
const tagValue = (r: DecisionRecord, prefix: string) =>
  r.tags.find((t) => t.startsWith(prefix))?.slice(prefix.length);

/** The full question and state must agree as well as the pointer. Neither a retry nor a
 * second referee on a different pin can give a row two votes in the same comparison. */
function paired(rows: readonly DecisionRecord[], gateId: string, model?: string, hash?: string) {
  const decisions = decisionRows(rows);
  const originals = new Map<string, Original>();
  for (const r of decisions) {
    if (r.gateId !== gateId || !answered(r) || typeof r.state !== "string") continue;
    if (hash !== undefined && r.questionHash !== hash) continue;
    originals.set(r.id, r as Original);
  }
  const pairs: Pair[] = [];
  const seen = new Set<string>();
  for (const second of decisions) {
    if (second.gateId !== `${gateId}.referee` || second.mode !== "shadow" || !answered(second))
      continue;
    const requested = tagValue(second, requestedTag) ?? second.model;
    if (!requested || (model !== undefined && requested !== model && second.model !== model))
      continue;
    const original = originals.get(tagValue(second, "of:") ?? "");
    if (
      !original ||
      original.questionHash !== second.questionHash ||
      original.stateHash !== second.stateHash ||
      original.verdict.kind !== second.verdict.kind
    )
      continue;
    const a = original.model ?? tagValue(second, primaryTag);
    const b = second.model ?? requested;
    if (!a || modelFamily(a) === modelFamily(b) || modelFamily(a) === modelFamily(requested))
      continue;
    const key = JSON.stringify([original.id, model ?? requested]);
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push({ original, second, models: [a, b] });
  }
  return { originals, pairs };
}

/** For review, any referee can nominate a row. Keep a record-only contradiction separate
 * so it never enters the denominator for disagreements between judges. */
export function refereeNominations(
  rows: readonly DecisionRecord[],
  gateId: string,
): ReadonlyMap<string, "disagree" | "record"> {
  const nominations = new Map<string, "disagree" | "record">();
  for (const { original, second } of paired(rows, gateId).pairs) {
    if (disagree(original, second)) nominations.set(original.id, "disagree");
    else if (matchesRecord(original, second) === false && !nominations.has(original.id))
      nominations.set(original.id, "record");
  }
  return nominations;
}

function compare(pairs: readonly Pair[], file: GateFile): RefereeReadout {
  const byPin = new Map<
    string,
    { models: Pair["models"]; n: number; differ: number; at: string }
  >();
  const table = { both: 0, gateOnly: 0, refereeOnly: 0, neither: 0 };
  const sources = file.labels?.sources ?? ["blind", "census"];
  let differ = 0;
  for (const { original, second, models } of pairs) {
    const key = JSON.stringify(models);
    const group = byPin.get(key) ?? { models, n: 0, differ: 0, at: second.at };
    group.n++;
    if (second.at > group.at) group.at = second.at;
    if (disagree(original, second)) {
      group.differ++;
      differ++;
    }
    byPin.set(key, group);
    if (!original.outcome || !isUnselected(original, { sources })) continue;
    const { truth, correct } = original.outcome;
    if (truth !== undefined && !truthFits(file.question, truth)) continue;
    const a = truth === undefined ? correct : leadMatches(original.verdict, truth);
    const b = matchesRecord(original, second);
    if (b === undefined) continue;
    table[a ? (b ? "both" : "gateOnly") : b ? "refereeOnly" : "neither"]++;
  }
  return {
    pairs: pairs.length,
    differ,
    disagreements: [...byPin.values()].map(({ models, n, differ, at }) => ({
      kind: "borrowed",
      via: { type: "disagreement", models, pairs: n, rate: differ / n },
      at,
    })),
    table,
  };
}

/** Read a bound from both gates without putting either judge on the other judge's rows. */
export function refereeReadout(
  rows: readonly DecisionRecord[],
  gate: GateFile,
  model: string,
): RefereeReadout {
  const file = parseGateFile(gate);
  return compare(paired(rows, file.id, model, hashQuestion(file.question)).pairs, file);
}

function requireDifferent(primary: string, model: string): void {
  const family = modelFamily(primary);
  if (family === modelFamily(model))
    throw new Error(
      `Refereeing needs two model families. ${primary} and ${model} are both ${family}.`,
    );
}

/** The ledger is the entire input population. In particular the sealed cases file is never
 * opened here. Only shadow replay after freeze can put its rows in reach of a referee. */
export async function refereeCases(options: RefereeOptions): Promise<RefereeResult> {
  const { ledger, model, oracle, dailyBudgetUsd = DEFAULT_DAILY_BUDGET_USD } = options;
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  if (options.limit !== undefined && !(Number.isSafeInteger(limit) && limit > 0))
    throw new Error("limit must be a positive integer");
  if (!model.trim()) throw new Error("A referee needs a model id.");
  const file = parseGateFile(options.gate);
  const hash = hashQuestion(file.question);
  const version = hashGateFile(file);
  const rows = await ledger.all();
  const id = `${file.id}.referee`;
  if (rows.some((r) => r.gateId === id && !tagValue(r, "of:")))
    throw new Error(`Gate id ${id} is already in use by another gate.`);
  const { originals, pairs } = paired(rows, file.id, model, hash);
  const done = new Set(pairs.map(({ original }) => original.id));
  const stages = {
    development: { asked: 0, already: 0 },
    holdout: { asked: 0, already: 0 },
    prospective: { asked: 0, already: 0 },
  };
  const pending: { row: Original; primary: string }[] = [];
  let stoppedAtLimit = false;
  for (const row of originals.values()) {
    // A file's requested id is evidence of the model only on its own configuration.
    const primary = row.model ?? (row.evidenceVersion === version ? file.model : undefined);
    if (!primary?.trim())
      throw new Error(`Cannot verify the model family of row ${row.id}. No model was recorded.`);
    requireDifferent(primary, model);
    if (hashState(row.state) !== row.stateHash)
      throw new Error(`The stored state of row ${row.id} does not match its hash.`);
    if (done.has(row.id)) stages[stageOf(row)].already++;
    else if (pending.length < limit) pending.push({ row, primary });
    else stoppedAtLimit = true;
  }

  let asked = 0;
  let failedOpen = 0;
  let stoppedAtBudget = false;
  let cost = 0;
  if (!oracle) {
    for (const { row } of pending) stages[stageOf(row)].asked++;
    asked = pending.length;
  } else if (pending.length) {
    const engine = new Engine({
      ledger,
      oracle: typeof oracle === "function" ? oracle() : oracle,
      mode: "shadow",
      dailyBudgetUsd,
      budgetUsd: dailyBudgetUsd,
    });
    // Even a probability of one cannot recommend an act. This gate has neither a promise
    // nor a controller. Its only job is to buy the first-order answer.
    const referee = engine.gate({
      id,
      question: file.question,
      mode: "shadow",
      policy: { actAbove: Number.POSITIVE_INFINITY },
    });
    for (const { row, primary } of pending) {
      if (engine.overBudget) {
        stoppedAtBudget = true;
        break;
      }
      const tags = row.tags.filter((t) => /^(origin|split|selection|case|group):/.test(t));
      tags.push(`of:${row.id}`, requestedTag + model);
      if (!row.model) tags.push(primaryTag + primary);
      const { decision } = await referee.ask(
        {
          text: row.state,
          hash: row.stateHash,
          trustedHash: row.trustedHash,
          untrusted: row.untrusted,
        },
        { baseline: "review", tags },
      );
      if (decision.detail.budgetExhausted === true) {
        stoppedAtBudget = true;
        break;
      }
      asked++;
      stages[stageOf(row)].asked++;
      if (decision.failedOpen) failedOpen++;
      else if (decision.model) requireDifferent(primary, decision.model);
    }
    cost = engine.spent;
  }
  return {
    dryRun: !oracle,
    stages,
    asked,
    failedOpen,
    cost,
    stoppedAtBudget,
    stoppedAtLimit,
    ...compare(
      asked && oracle ? paired(await ledger.all(), file.id, model, hash).pairs : pairs,
      file,
    ),
  };
}
