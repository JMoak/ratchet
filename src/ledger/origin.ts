/**
 * Where a row's decision came from, as tags the evidence code reads.
 *
 * A label's source says who answered. It does not say when the decision was made relative to the
 * gate's configuration, nor why that case is in the ledger at all, and both decide what a row may
 * prove. Rows replayed from imported cases (`cases/run.ts`) carry these tags; rows an application
 * writes through `Gate.ask` carry none and read exactly as before.
 *
 * - `origin:history`: the decision was made before the gate's configuration was frozen (or its
 *   time is unknown). Such a row can fit a bar and support an estimate, and can never be a
 *   planned act: a planned sample holds only decisions made after the configuration was fixed,
 *   so history cannot promote a gate however many rows of it agree (`acceptance.ts`,
 *   `isPlannedAct`).
 * - `split:dev`, `split:holdout`: the side of the sealed split the case was assigned at ingest.
 *   Holdout rows are asked once, after a freeze, and graded `backtested`.
 * - `selection:targeted`, `selection:unknown`: the case was chosen for a reason related to its
 *   content or outcome, or nobody has said how it was chosen. Such a row is never an unselected
 *   row, so no bar is fitted on it (invariant 5; `calibration.ts`, `isUnselected`).
 * - `case:<task>:<id>` and `group:<group>`: which case, and its unit of independence, which a
 *   plan caps acts by (`GROUP_TAG_PREFIX`).
 * - `of:<recordId>`: the row is a second opinion on another row (a referee's answer to the same
 *   question about the same state, under its own gate id). It belongs to the referee's gate and
 *   is no part of the first gate's record, nor of the question's own calibration.
 */

import type { DecisionRecord } from "./ledger.ts";

type Tagged = Pick<DecisionRecord, "tags">;

export const HISTORY_TAG = "origin:history";
export const DEV_TAG = "split:dev";
export const HOLDOUT_TAG = "split:holdout";
export const SELECTION_TARGETED_TAG = "selection:targeted";
export const SELECTION_UNKNOWN_TAG = "selection:unknown";

/** The tag prefix a gate file's plan groups acts by. */
export const GROUP_TAG_PREFIX = "group:";

export const CASE_TAG_PREFIX = "case:";

export const caseTag = (task: string, id: string): string => `${CASE_TAG_PREFIX}${task}:${id}`;

export const groupTag = (group: string): string => `${GROUP_TAG_PREFIX}${group}`;

/** True for a row replayed from a decision made before its gate was frozen. */
export const isHistory = (r: Tagged): boolean => r.tags.includes(HISTORY_TAG);

/** True for a row of the sealed holdout. */
export const isHoldout = (r: Tagged): boolean => r.tags.includes(HOLDOUT_TAG);

/** True for a row whose case was not a census or a uniform draw of its population. */
export const isSelectedCase = (r: Tagged): boolean =>
  r.tags.includes(SELECTION_TARGETED_TAG) || r.tags.includes(SELECTION_UNKNOWN_TAG);

export const SECOND_OPINION_TAG_PREFIX = "of:";

export const secondOpinionTag = (recordId: string): string =>
  `${SECOND_OPINION_TAG_PREFIX}${recordId}`;

/** True for a row that seconds another row: a referee's answer, never the gate's own. */
export const isSecondOpinion = (r: Tagged): boolean =>
  r.tags.some((t) => t.startsWith(SECOND_OPINION_TAG_PREFIX));

/** The case a row was replayed from, as its `case:` tag; undefined for a row no case produced. */
export const caseTagOf = (r: Tagged): string | undefined =>
  r.tags.find((t) => t.startsWith(CASE_TAG_PREFIX));
