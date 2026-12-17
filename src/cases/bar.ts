import { exactLowerBound, type ResolvedPlan } from "../acceptance.ts";
import { type ActRow, type EdgeTest, EXACT_BAR_EDGES } from "../ledger/exact-bar.ts";
import { binomialTail } from "../math.ts";
import { isProbability } from "../questions.ts";

/** Aim for four chances in five to limit wasted waits while keeping as much coverage as possible. */
export const PASS_CHANCE_GOAL = 0.8;

export interface FreezeEdge extends EdgeTest {
  /** Share of eligible rows that would act. The bound and estimate count whole groups. */
  readonly coverage: number;
  readonly estimatedPrecision: number;
  readonly passChance: number;
}

export interface BarProposal {
  readonly rows: number;
  /** Every permitted preset edge, lowest first, including those below the promise. */
  readonly edges: readonly FreezeEdge[];
  /** Absent when no edge's exact lower bound reaches the promise. */
  readonly proposed?: FreezeEdge;
  readonly reachesGoal: boolean;
}

/**
 * Compare preset bars on eligible development rows from `actRows`, grouped as in the plan.
 * A group counts once at every edge its highest score reaches, and is wrong at every edge
 * its highest wrong score reaches. Each Clopper-Pearson bound is for its own edge. Looking
 * at all the edges gives no simultaneous guarantee for the chosen bar.
 *
 * Estimate precision with the Jeffreys add-half mean, (right + 1/2) / (groups + 1), so a
 * few clean groups never imply certainty. The binomial tail then estimates the chance of at
 * most the planned number of errors in independent acts. Reusing the rows that chose the
 * bar flatters this estimate. Only the planned test on fresh acts decides qualification.
 */
export function proposeBar(
  rows: readonly ActRow[],
  plan: ResolvedPlan,
  refuseBelow = 0,
): BarProposal {
  const { target, confidence, sampleSize, maxErrors } = plan;
  if (!isProbability(refuseBelow)) throw new Error("refuseBelow must be a probability in [0, 1]");
  for (const [i, row] of rows.entries()) {
    if (!isProbability(row.go)) throw new Error(`row ${i}: go must be a probability in [0, 1]`);
    if (typeof row.right !== "boolean") throw new Error(`row ${i}: right must be a boolean`);
    if (row.group !== undefined && typeof row.group !== "string")
      throw new Error(`row ${i}: group must be a string`);
  }
  const sorted = rows.toSorted((a, b) => b.go - a.go);
  const groups = new Set<string | number>();
  const wrong = new Set<string | number>();
  const edges: FreezeEdge[] = [];
  let proposed: FreezeEdge | undefined;
  let count = 0;
  for (const edge of EXACT_BAR_EDGES) {
    if (edge <= refuseBelow) break;
    for (;;) {
      const row = sorted[count];
      if (!row || row.go < edge) break;
      // A numeric index is unique even when a named group looks like a row number.
      const key = row.group ?? count;
      groups.add(key);
      if (!row.right) wrong.add(key);
      count++;
    }
    const right = groups.size - wrong.size;
    const lowerBound = exactLowerBound(right, groups.size, confidence);
    const estimatedPrecision = (right + 0.5) / (groups.size + 1);
    const passChance = binomialTail(sampleSize, sampleSize - maxErrors, estimatedPrecision);
    const point = {
      edge,
      rows: count,
      coverage: rows.length ? count / rows.length : 0,
      units: groups.size,
      wrong: wrong.size,
      lowerBound,
      accepted: lowerBound >= target,
      estimatedPrecision,
      passChance,
    };
    edges.push(point);
    // Descending edges give the lower bar every tie. Once the goal is met, prefer
    // coverage over a still higher chance of passing.
    if (
      point.accepted &&
      (!proposed || passChance >= PASS_CHANCE_GOAL || passChance >= proposed.passChance)
    )
      proposed = point;
  }
  return {
    rows: rows.length,
    edges: edges.reverse(),
    ...(proposed ? { proposed } : {}),
    reachesGoal: proposed !== undefined && proposed.passChance >= PASS_CHANCE_GOAL,
  };
}
