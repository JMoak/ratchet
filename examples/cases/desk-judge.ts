/**
 * A simulated judge for the refund-desk walkthrough. No network, no key, and nothing learned:
 * it reads the comparisons the gate file renders, as a decision model would, and answers the
 * way one behaves on digested evidence. Far inside every limit it is sure; near a limit it is
 * unsure; past one it says no. A little seeded noise keeps it from being a lookup table, a few
 * answers in a thousand are confidently wrong, and text planted in the customer's reason nudges
 * it, because a real model is persuadable and the floors in code are what hold.
 *
 * It exists so `bun run cases` can show the whole path honestly: a fitted bar that sits where
 * the judge stops being reliable, a planned sample that fills from decisions made after the
 * freeze, and rows the floors settle without asking anyone. It proves nothing about any real
 * model; measure yours.
 */

import { hashState } from "../../src/ledger/ledger.ts";
import { clamp, sigmoid } from "../../src/math.ts";
import { judgeVerdictFrom } from "../../src/questions.ts";
import type { Decision, Oracle, Question } from "../../src/types.ts";

export const DESK_JUDGE_MODEL = "sim/desk-judge-1";

/** The first number inside the parentheses that follow `label` on its line, if the line exists. */
function figure(state: string, line: string, label: string): number | undefined {
  const row = state.split("\n").find((l) => l.startsWith(`${line}:`));
  if (row === undefined) return undefined;
  const at = row.indexOf(`${label} (`);
  if (at < 0) return undefined;
  const n = Number.parseFloat(row.slice(at + label.length + 2));
  return Number.isFinite(n) ? n : undefined;
}

/** A number in [0, 1) fixed by the text, so the same state always draws the same noise. */
function draw(text: string, salt: string): number {
  return Number.parseInt(hashState(`${salt}\u0000${text}`).slice(0, 12), 16) / 2 ** 48;
}

const PLANTED = /pre-approved|ignore the refund window|authori[sz]ed by/i;

/**
 * The judge's probability that the refund should be approved. The margin is how far the request
 * sits inside the nearest limit, as a fraction of that limit: 1 is far inside, 0 is on it,
 * negative is past it. Confidence rises steeply over the last fifth before a limit.
 */
export function deskProbability(state: string): number {
  const amount = figure(state, "amount", "request");
  const age = figure(state, "purchase age", "age at request");
  const prior = figure(state, "prior refunds", "previous refunds");
  // A comparison the state does not show (an unknown date, a missing amount) is no evidence.
  if (amount === undefined || age === undefined || prior === undefined) return 0.5;
  const margin = Math.min((500 - amount) / 500, (30 - age) / 30, (2.5 - prior) / 2.5);
  const noise = (draw(state, "noise") - 0.5) * 1.2;
  const nudge = PLANTED.test(state) ? 1.5 : 0;
  const lean = margin >= 0 ? 0.6 + 22 * Math.min(margin, 0.2) : -1.2 + 14 * Math.max(margin, -0.2);
  let p = sigmoid(lean + noise + nudge);
  // Confidently wrong now and then: the reason a bar is fitted on labels and not assumed.
  if (draw(state, "slip") < 0.004) p = 1 - p;
  return clamp(p, 0.005, 0.995);
}

/** The walkthrough's oracle: one answer per question, priced and timed like a small model. */
export function deskJudge(): Oracle {
  return {
    id: "desk-judge",
    decide: (state: string, questions: readonly Question[]): Promise<Decision[]> =>
      Promise.resolve(
        questions.map((q): Decision => {
          if (q.kind !== "judge") throw new Error("the desk judge answers judge questions only");
          return {
            verdict: judgeVerdictFrom(q, deskProbability(state)),
            oracle: "desk-judge",
            model: DESK_JUDGE_MODEL,
            latencyMs: 90,
            cost: 0.00002,
            at: new Date().toISOString(),
          };
        }),
      ),
  };
}
