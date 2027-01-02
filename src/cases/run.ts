import { isPlannedAct } from "../acceptance.ts";
import { Engine } from "../engine.ts";
import {
  type DecisionRecord,
  decisionRows,
  hashQuestion,
  hashState,
  type Ledger,
  labelHistory,
  type Outcome,
  settledWithoutAnswer,
} from "../ledger/ledger.ts";
import {
  caseTag,
  caseTagOf,
  DEV_TAG,
  groupTag,
  HISTORY_TAG,
  HOLDOUT_TAG,
  isHistory,
  isHoldout,
  SELECTION_TARGETED_TAG,
  SELECTION_UNKNOWN_TAG,
} from "../ledger/origin.ts";
import { leadMatches, truthFits } from "../ledger/truth.ts";
import { hashPolicy } from "../policy.ts";
import type { RolloutCheckpoint, RolloutStatus } from "../rollout.ts";
import type { Oracle } from "../types.ts";
import {
  type AnswerClass,
  answerClass,
  byDecisionTime,
  type Case,
  type CaseAnswer,
  CaseError,
  labelOrder,
  ledgerSource,
} from "./case.ts";
import type { GateFile } from "./files.ts";
import { type CompiledGate, compileGateFile } from "./gatefile.ts";
import { checkedLock, type GateLock, gateFromLock, LOCK_SCHEMA } from "./lock.ts";
import { placeholders } from "./validate.ts";

export const DEFAULT_DAILY_BUDGET_USD = 0.5;

type ReplayInput = {
  readonly ledger: Ledger;
  /** For older locks, pass the complete case file in foldCases order. */
  readonly cases: readonly Case[];
  /** Cap new gate requests across both stages. Repairs cost no requests. */
  readonly limit?: number;
  /** After restoring the provider, try the next unused case under the same exact pin. */
  readonly resumePin?: boolean;
} & (
  | { readonly gate: GateFile; readonly lock?: never }
  | { readonly lock: GateLock; readonly gate?: GateFile }
);

export type ShadowOptions = ReplayInput & {
  readonly oracle: Oracle;
  readonly dailyBudgetUsd?: number;
};

export type CaseStage = "development" | "holdout" | "prospective";

export interface StageCounts {
  cases: number;
  asked: number;
  already: number;
  repaired: number;
  labels: Record<AnswerClass, number>;
  invalidTruths: number;
  floored: number;
  failedOpen: number;
  /** Included in asked or already, but unusable under this lock. */
  excludedByPin?: number;
  cost: number;
}

export interface ShadowResult {
  readonly stages: Readonly<Record<CaseStage, StageCounts>>;
  readonly skippedHistory: number;
  readonly stoppedAtBudget: boolean;
  readonly stoppedAtLimit: boolean;
  readonly pinMismatch?: PinMismatch;
  readonly rollout?: RolloutStatus;
  readonly checkpoint?: RolloutCheckpoint;
}

export interface PinMismatch {
  readonly expected: string;
  /** Null when an answered request did not identify its model. */
  readonly recorded: string | null;
  readonly stage: "holdout" | "prospective";
  /** Still to ask, including retryable failures and cases beyond the request limit. */
  readonly remaining: { readonly holdout: number; readonly prospective: number };
}

const counts = (): StageCounts => ({
  cases: 0,
  asked: 0,
  already: 0,
  repaired: 0,
  labels: { blind: 0, census: 0, moment: 0, consequence: 0 },
  invalidTruths: 0,
  floored: 0,
  failedOpen: 0,
  cost: 0,
});

function tags(c: Case, stage: CaseStage): string[] {
  const { group, selection, split } = c.snapshot;
  const result = [caseTag(c.task, c.id)];
  if (group !== undefined) result.push(groupTag(group));
  if (selection.kind === "targeted") result.push(SELECTION_TARGETED_TAG);
  if (selection.kind === "unknown") result.push(SELECTION_UNKNOWN_TAG);
  if (stage !== "prospective") {
    result.push(HISTORY_TAG);
    if (split === "dev") result.push(DEV_TAG);
    if (stage === "holdout") result.push(HOLDOUT_TAG);
  }
  return result;
}

/** A policy edit changes the recorded ruling, and a projection edit changes the evidence
 * even when the rubric is identical. Neither can reuse the other configuration's decisions. */
export function replayRows(
  compiled: CompiledGate,
  rows: readonly DecisionRecord[],
): DecisionRecord[] {
  const { file, evidenceVersion } = compiled;
  const question = hashQuestion(file.question);
  const policy = hashPolicy(file.policy);
  return decisionRows(rows).filter(
    (r) =>
      r.gateId === file.id &&
      r.mode === "shadow" &&
      !r.failedOpen &&
      r.questionHash === question &&
      r.evidenceVersion === evidenceVersion &&
      r.policyHash === policy &&
      caseTagOf(r) !== undefined,
  );
}

/** Usually empty. An exception binds the case identity, so neither a later label nor a
 * different order of replay can make a decision shown at approval prospective. */
export function skewedHistory(dev: readonly Case[], frozenAt: string): string[] {
  const boundary = Date.parse(frozenAt);
  return dev
    .filter((c) => datedSince(c, boundary))
    .map(({ task, id }) => hashState(caseTag(task, id)));
}

export function replayHistory(
  lock: GateLock,
  cases: readonly Case[],
  ledger: readonly DecisionRecord[],
) {
  const boundary = Date.parse(lock.frozenAt);
  const skewed = new Set(lock.skewedHistory);
  const history = new Set<string>();
  // Before locks carried exceptions, the approval counted the first N snapshots of
  // this task. foldCases preserves that append order, including on later answers.
  const legacy = lock.schema !== LOCK_SCHEMA;
  let prefix = legacy ? lock.approval.selections.reduce((n, s) => n + s.cases, 0) : 0;
  for (const c of cases) {
    if (c.task !== lock.gate.task || c.snapshot.split === "holdout") continue;
    const tag = caseTag(c.task, c.id);
    if (
      prefix > 0 ||
      (legacy && c.snapshot.split === "dev") ||
      !datedSince(c, boundary) ||
      (skewed.size > 0 && skewed.has(hashState(tag)))
    )
      history.add(tag);
    if (prefix > 0) prefix--;
  }
  // A refit changes the policy hash. Check prior visibility before replayRows
  // restricts billing and label repairs to the matching policy.
  const start = phaseStart(lock, ledger);
  for (const [i, row] of ledger.entries()) {
    const tag = caseTagOf(row);
    if (!tag) continue;
    const at = Date.parse(row.at);
    if (at < boundary || (isHistory(row) && (i < start || at === boundary))) history.add(tag);
  }
  return { history, missing: prefix };
}

function datedSince(c: Case, boundary: number): boolean {
  return c.snapshot.at !== null && Date.parse(c.snapshot.at) >= boundary;
}

function phaseStart(lock: GateLock, ledger: readonly DecisionRecord[]): number {
  const cp = lock.checkpoint;
  const from = cp.format === 3 && cp.accepted ? cp.accepted.from : cp.afterId;
  return from === null ? 0 : ledger.findIndex((r) => r.id === from) + 1;
}

export class ReplayedHistoryError extends CaseError {}

function checkLegacySample(
  lock: GateLock,
  ledger: readonly DecisionRecord[],
  rows: readonly DecisionRecord[],
  history: ReadonlySet<string>,
) {
  const { checkpoint, pin } = lock;
  const accepted = checkpoint.format === 3 && checkpoint.accepted;
  const active = new Set(
    accepted ? accepted.sample : ledger.slice(phaseStart(lock, ledger)).map((r) => r.id),
  );
  const overlap = rows.some(
    (row) =>
      active.has(row.id) &&
      (pin === undefined || row.model === pin) &&
      isPlannedAct(row) &&
      history.has(caseTagOf(row) ?? ""),
  );
  if (overlap)
    throw new ReplayedHistoryError(
      "This evidence phase includes development cases as planned acts. Review the original case file and freeze again before qualifying on fresh decisions.",
    );
}

type Answered = Pick<DecisionRecord, "at" | "verdict">;
type Attachment = { outcome: Outcome; cls: AnswerClass };

function labels(row: Answered, answers: readonly CaseAnswer[]): Attachment[] {
  return answers.map((a) => ({
    cls: answerClass(a),
    outcome: {
      // Outcome needs a timestamp. For undated answers use the stable decision row time,
      // so an interrupted replay can recognize the same label on the next run.
      at: a.at ?? row.at,
      source: ledgerSource(a),
      truth: a.truth,
      correct: leadMatches(row.verdict, a.truth),
      ...(a.note !== undefined ? { note: a.note } : {}),
    },
  }));
}

const identity = (o: Outcome) => JSON.stringify([o.source, o.at, o.truth, o.correct, o.note]);

/** Compare the entire history, including partial writes. A later export can add a weaker
 * answer. On an append-only ledger the strongest one must then be made latest again, even
 * if a crash fell between those two appends. Each source still has one adjudication vote. */
function missing(row: DecisionRecord, answers: readonly CaseAnswer[]): Attachment[] {
  const wanted = labels(row, answers);
  const history = labelHistory(row);
  // A direct and a reviewed answer can both map to the same assisted source.
  const seen = new Map<string, number>();
  for (const o of history) {
    const key = identity(o);
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const add = wanted.filter(({ outcome }) => {
    const key = identity(outcome);
    const n = seen.get(key) ?? 0;
    if (!n) return true;
    seen.set(key, n - 1);
    return false;
  });
  const best = wanted.at(-1);
  const last = add.at(-1)?.outcome ?? history.at(-1);
  if (
    best &&
    last?.source?.startsWith("case:") &&
    identity(last) !== identity(best.outcome) &&
    wanted.some((l) => identity(l.outcome) === identity(last))
  )
    add.push(best);
  return add;
}

interface Request {
  readonly c: Case;
  readonly stage: CaseStage;
  readonly answers: readonly CaseAnswer[];
}

type Drift = Omit<PinMismatch, "remaining">;

function changedPin(
  pin: string | undefined,
  recorded: string | undefined,
  stage: CaseStage,
): Drift | undefined {
  if (stage === "development" || pin === undefined || recorded === pin) return undefined;
  const id = typeof recorded === "string" && recorded.trim() ? recorded : null;
  return { expected: pin, recorded: id, stage };
}

/** A paid answer can survive a crash before the checkpoint rewrite. Only a later
 * answer from the pinned model clears the pause, never a floor or a failed request. */
function lastDrift(rows: readonly DecisionRecord[], pin: string | undefined): Drift | undefined {
  if (pin === undefined) return undefined;
  const last = rows.findLast((r) => !settledWithoutAnswer(r) && (!isHistory(r) || isHoldout(r)));
  return last && changedPin(pin, last.model, isHoldout(last) ? "holdout" : "prospective");
}

function pause(
  drift: Drift | undefined,
  stages: ShadowResult["stages"],
): Pick<ShadowResult, "pinMismatch"> {
  if (!drift) return {};
  const pending = (s: StageCounts) => s.cases - s.already - s.repaired - s.asked + s.failedOpen;
  const remaining = { holdout: pending(stages.holdout), prospective: pending(stages.prospective) };
  return { pinMismatch: { ...drift, remaining } };
}

function projectCase(compiled: CompiledGate, c: Case, stage: CaseStage) {
  try {
    return compiled.project(c.snapshot.input);
  } catch (e) {
    // Digest diagnostics can quote an invalid date from the input.
    if (stage === "holdout")
      throw new CaseError("Could not project a sealed holdout case. Check the input mapping.");
    throw e;
  }
}

/** Plan from the same snapshot for a preview and a run. No holdout is accepted without
 * a lock, even if the request limit would otherwise stop short of it. */
async function schedule(options: ReplayInput) {
  const { cases, lock, limit = Number.POSITIVE_INFINITY } = options;
  if (options.limit !== undefined && !(Number.isSafeInteger(limit) && limit > 0))
    throw new CaseError("limit must be a positive integer");
  const compiled = lock
    ? compileGateFile(checkedLock(lock).gate, lock.pin === undefined ? {} : { pin: lock.pin })
    : compileGateFile(options.gate);
  const ledger = await options.ledger.all();
  const prior = lock && replayHistory(lock, cases, ledger);
  if (prior?.missing)
    throw new ReplayedHistoryError(
      "This older lock was approved with more development cases. Restore the full case file in its original order.",
    );
  const stages = { development: counts(), holdout: counts(), prospective: counts() };
  const groups: Record<CaseStage, Case[]> = { development: [], holdout: [], prospective: [] };
  const seen = new Set<string>();
  for (const c of cases) {
    if (c.snapshot.split === "holdout" && !lock)
      throw new CaseError("The holdout is sealed until freeze.");
    if (c.task !== compiled.file.task) continue;
    const tag = caseTag(c.task, c.id);
    if (seen.has(tag)) throw new CaseError("Duplicate case. Fold all events before replay.");
    seen.add(tag);
    if (c.snapshot.split === "holdout") groups.holdout.push(c);
    else if (prior && !prior.history.has(tag)) groups.prospective.push(c);
    else groups.development.push(c);
  }
  const rows = replayRows(compiled, ledger);
  if (lock && lock.schema !== LOCK_SCHEMA && prior)
    checkLegacySample(lock, ledger, rows, prior.history);
  const drift = lastDrift(rows, lock?.pin);
  if (options.resumePin && !drift) {
    throw new CaseError("Resuming a model pin needs a frozen replay paused by a model change.");
  }
  const paused = drift !== undefined && !options.resumePin;
  const existing = new Map<string, DecisionRecord>();
  for (const row of rows) {
    const tag = caseTagOf(row);
    if (tag && !existing.has(tag)) existing.set(tag, row);
  }
  const requests: Request[] = [];
  const repairs: { stage: CaseStage; id: string; add: Attachment[] }[] = [];
  let stoppedAtLimit = false;
  let skippedHistory = 0;
  for (const stage of ["development", "holdout", "prospective"] as const) {
    const stats = stages[stage];
    for (const c of groups[stage].sort(byDecisionTime)) {
      const row = existing.get(caseTag(c.task, c.id));
      // Freeze seals development against new requests. A late answer may still finish
      // a matching decision already bought under this exact configuration.
      const repairOnly = lock !== undefined && stage === "development";
      if (repairOnly) {
        skippedHistory++;
        if (!row) continue;
      }
      const answers = labelOrder(
        c.answers.filter((a) => truthFits(compiled.file.question, a.truth)),
      );
      if (row) {
        const offPin = !settledWithoutAnswer(row) && changedPin(lock?.pin, row.model, stage);
        if (offPin) stats.excludedByPin = (stats.excludedByPin ?? 0) + 1;
        const add = offPin ? [] : missing(row, answers);
        if (add.length) repairs.push({ stage, id: row.id, add });
        else if (repairOnly) continue;
        else stats.already++;
      } else if (!paused) {
        if (requests.length < limit) requests.push({ c, stage, answers });
        else stoppedAtLimit = true;
      }
      stats.cases++;
      stats.invalidTruths += c.answers.length - answers.length;
    }
  }
  return { compiled, stages, skippedHistory, requests, repairs, stoppedAtLimit, drift };
}

/** No oracle, controller or writer is constructed to count what remains. */
export async function previewCases(options: ReplayInput) {
  const { stages, skippedHistory, requests, repairs, stoppedAtLimit, drift } =
    await schedule(options);
  for (const { stage } of repairs) stages[stage].repaired++;
  const paused = pause(drift, stages);
  for (const { stage } of requests) stages[stage].asked++;
  return { stages, skippedHistory, stoppedAtLimit, ...paused };
}

async function attach(engine: Engine, stats: StageCounts, id: string, add: Attachment[]) {
  for (const { outcome, cls } of add) {
    if (!(await engine.label(id, outcome)))
      throw new Error(`Ledger lost decision ${id} before labelling`);
    stats.labels[cls]++;
  }
}

/** One engine records the counterfactual in shadow forever. Only the other engine's
 * controller may change mode. They share the very same ledger so a phase begun on an
 * empty target can witness the first append, including one followed by a crash. */
export async function shadowCases(options: ShadowOptions): Promise<ShadowResult> {
  const { ledger, oracle, lock, dailyBudgetUsd = DEFAULT_DAILY_BUDGET_USD } = options;
  const plan = await schedule(options);
  const { compiled, stages, skippedHistory, requests, repairs, stoppedAtLimit } = plan;
  if (placeholders(compiled.file).length)
    throw new CaseError("Replace gate placeholders before replay.");
  const engine = new Engine({
    oracle,
    ledger,
    keepState: true,
    mode: "shadow",
    dailyBudgetUsd,
    budgetUsd: dailyBudgetUsd,
  });
  const gate = engine.gate({ ...compiled.spec, mode: "shadow" });
  const controller = lock
    ? gateFromLock(new Engine({ oracle, ledger }), lock).gate.rollout
    : undefined;

  // Repair before evaluating an existing sample. A newly arrived correction may change
  // whether a saved promotion still passes, and needs no room under today's spend cap.
  for (const { stage, id, add } of repairs) {
    await attach(engine, stages[stage], id, add);
    stages[stage].repaired++;
  }
  const initial = await controller?.evaluate();
  let stoppedAtBudget = false;
  let drift = plan.drift;
  for (const { c, stage, answers } of requests) {
    if (engine.overBudget) {
      stoppedAtBudget = true;
      break;
    }
    const stats = stages[stage];
    const before = engine.spent;
    const state = projectCase(compiled, c, stage);
    const { decision, recordId } = await gate.ask(state, {
      baseline: "review",
      tags: tags(c, stage),
    });
    stats.cost += engine.spent - before;
    if (decision.detail.budgetExhausted === true) {
      stoppedAtBudget = true;
      break;
    }
    stats.asked++;
    if (decision.failedOpen) {
      stats.failedOpen++;
      if (drift) break;
      continue;
    }
    if (decision.strategy === "floored") stats.floored++;
    else {
      drift = changedPin(lock?.pin, decision.model, stage);
      if (drift) {
        stats.excludedByPin = (stats.excludedByPin ?? 0) + 1;
        break;
      }
    }
    await attach(engine, stats, recordId, labels(decision, answers));
  }
  const result = {
    stages,
    skippedHistory,
    stoppedAtBudget,
    stoppedAtLimit,
    ...pause(drift, stages),
  };
  if (!controller || !initial) return result;
  // A repair alone may have completed the plan. Keep that verdict in the report instead
  // of replacing it with the first (empty) read of the new phase.
  const final = requests.length ? await controller.evaluate() : initial;
  const rollout =
    !drift &&
    initial.mode === final.mode &&
    (initial.acceptance?.status === "accepted" || initial.acceptance?.status === "rejected")
      ? initial
      : final;
  const checkpoint = controller.checkpoint();
  if (!checkpoint) throw new CaseError(rollout.reason);
  return { ...result, rollout, checkpoint };
}
