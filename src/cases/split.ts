/**
 * The sealed split: which cases a gate is developed on and which are set aside to test it once.
 *
 * It is fixed at the first ingest, before any gate, rubric or model answer exists, so nothing a
 * gate gets wrong can influence which cases judge it. Whole groups go to one side, so neither
 * side learns from a repeat customer on the other, and the holdout is the most recent groups by
 * first decision, so development precedes validation in event time, as fitting precedes acting
 * in deployment. A case with no group is a group of its own (`CaseSnapshot.group`).
 */
import { CaseError, type CaseEvent, type CaseSplit, caseKey, foldCases } from "./case.ts";

export interface SplitOptions {
  /** Share of dated groups set aside, most recent first. Default 0.3; 0 seals nothing. */
  readonly holdoutShare?: number;
  /** Fewer dated groups than this and nothing is sealed: a holdout that small tests nothing. */
  readonly minGroups?: number;
  /** Even an empty existing file means the original split is fixed. */
  readonly existing?: readonly CaseEvent[];
  /** Only decisions at or after this instant can leave a sealed group's history behind. */
  readonly frozenAt?: string;
}

export interface SplitSummary {
  /** Counts refer to the incoming cases, including cases seen before. */
  readonly dev: number;
  readonly holdout: number;
  /** New cases joining a group sealed by a previous import. */
  readonly lateSealed: number;
  readonly unsplit: number;
  /** Groups with at least one dated case; an ungrouped dated case counts as one. */
  readonly datedGroups: number;
  readonly holdoutGroups: number;
  readonly reason: "assigned" | "too few dated groups" | "disabled" | "existing split";
  readonly minGroups: number;
}

export interface SplitResult {
  readonly events: readonly CaseEvent[];
  readonly summary: SplitSummary;
}

/** The unit a case is split by: its group, or itself when it has none. */
const unitOf = (task: string, id: string, group: string | undefined): string =>
  group !== undefined ? `g\u0000${group}` : `c\u0000${task}\u0000${id}`;

/**
 * Assign each incoming snapshot its side. A group's first decision sets its place in time, and
 * its later decisions, even undated ones, follow it. A group with no dated case cannot be placed
 * in time and is development. When the case file already exists (`existing`), cases already in
 * it keep their side. Late history of a sealed group must stay out of development, including
 * undated cases. Only a known decision at or after the freeze is prospective (as in run.ts).
 */
export function assignSplits(
  events: readonly CaseEvent[],
  options: SplitOptions = {},
): SplitResult {
  const { holdoutShare = 0.3, minGroups = 20, existing, frozenAt } = options;
  const boundary = frozenAt === undefined ? undefined : Date.parse(frozenAt);
  if (boundary !== undefined && !Number.isFinite(boundary)) {
    throw new CaseError("frozenAt must be a valid instant");
  }
  if (!Number.isFinite(holdoutShare) || holdoutShare < 0 || holdoutShare >= 1) {
    throw new CaseError("--holdout-share must be at least 0 and less than 1");
  }
  if (!Number.isSafeInteger(minGroups) || minGroups < 1) {
    throw new CaseError("minGroups must be a positive integer");
  }
  const cases = foldCases(events);
  const first = new Map<string, number>();
  for (const {
    task,
    id,
    snapshot: { at, group },
  } of cases) {
    if (at === null) continue;
    const unit = unitOf(task, id, group);
    first.set(unit, Math.min(first.get(unit) ?? Infinity, Date.parse(at)));
  }
  const sides = new Map<string, CaseSplit | undefined>();
  const sealed = new Set<string>();
  let reason: SplitSummary["reason"];
  if (existing !== undefined) {
    // Let the spine check changed snapshots, including changes to the selection declaration.
    foldCases([...existing, ...events]);
    for (const e of existing) {
      if (e.kind !== "snapshot") continue;
      const key = caseKey(e.task, e.id);
      if (sides.has(key) && sides.get(key) !== e.split) {
        throw new CaseError(`conflicting existing splits for ${e.task}/${e.id}`);
      }
      sides.set(key, e.split);
      if (e.split === "holdout") sealed.add(unitOf(e.task, e.id, e.group));
    }
    reason = "existing split";
  } else if (first.size < minGroups) reason = "too few dated groups";
  else if (holdoutShare === 0) reason = "disabled";
  else {
    const ordered = [...first].sort(([a, ta], [b, tb]) => ta - tb || (a < b ? -1 : a > b ? 1 : 0));
    const n = Math.min(first.size - 1, Math.round(first.size * holdoutShare));
    for (const [unit] of ordered.slice(first.size - n)) sealed.add(unit);
    reason = n ? "assigned" : "disabled";
  }
  let dev = 0;
  let holdout = 0;
  let lateSealed = 0;
  let unsplit = 0;
  const incomingSealed = new Set<string>();
  for (const {
    task,
    id,
    snapshot: { group, at },
  } of cases) {
    const key = caseKey(task, id);
    const unit = unitOf(task, id, group);
    if (existing === undefined) sides.set(key, sealed.has(unit) ? "holdout" : "dev");
    else if (!sides.has(key) && sealed.has(unit)) {
      const prospective = boundary !== undefined && at !== null && Date.parse(at) >= boundary;
      if (!prospective) {
        sides.set(key, "holdout");
        lateSealed++;
      }
    }
    const side = sides.get(key);
    if (side === "holdout") {
      holdout++;
      incomingSealed.add(unit);
    } else if (side === "dev") dev++;
    else unsplit++;
  }
  return {
    events: events.map((e) => {
      if (e.kind !== "snapshot") return e;
      const { split: _split, ...rest } = e;
      const split = sides.get(caseKey(e.task, e.id));
      return split ? { ...rest, split } : rest;
    }),
    summary: {
      dev,
      holdout,
      lateSealed,
      unsplit,
      datedGroups: first.size,
      holdoutGroups: incomingSealed.size,
      reason,
      minGroups,
    },
  };
}
