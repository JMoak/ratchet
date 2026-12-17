/**
 * What imported history can and cannot prove, exact. Three questions the onboarding path
 * (`docs/design/cases.md`) turns on, each answered in closed form, so nothing here is simulated:
 *
 * - A holdout read more than once. The zero-error plan passes a gate sitting exactly at its
 *   promise with probability q = p^n. Several candidate rubrics tried against one holdout each get
 *   that chance, less whatever errors they share, so "freeze, look, revise, look again" turns a 5%
 *   test into a coin toss. This is why a holdout is read once.
 * - Clustered rows. Acts of one customer or session succeed and fail together. If a group's acts
 *   share one outcome with probability rho and are independent otherwise, the plan passes with
 *   the product over groups of rho·p + (1 − rho)·p^m, which is far above p^n once groups are
 *   large. One act per group restores the level. This is why a gate file's plan takes one.
 * - Noisy historical labels. Blind re-review of the rows where gate and record disagree removes
 *   the record's false "wrong"s and nothing else: where both are wrong they agree. The share of
 *   the gate's errors the record repeats stays invisible, and bounding it takes a uniform blind
 *   sample of agreements about as large as the plan itself.
 */
import { requiredActs } from "../src/acceptance.ts";
import { heading, note, pct, table } from "./lib.ts";

const PROMISE = 0.98;
const ALPHA = 0.05;

/** The chance a zero-error plan of `n` acts passes when each act is right with chance `p`. */
export const passClean = (p: number, n: number): number => Math.exp(n * Math.log(p));

/**
 * The chance at least one of `k` candidates passes a zero-error test on one holdout of `n` acts,
 * each candidate right on an act with chance `p`. An act's outcome is common to every candidate
 * with probability `shared` (the candidates err on the same hard cases) and drawn afresh for each
 * candidate otherwise. With c common acts, all are clean with chance p^c, and then at least one
 * candidate is clean on its own n − c acts with chance 1 − (1 − p^(n−c))^k.
 */
export function passAnyOf(k: number, p: number, n: number, shared: number): number {
  const weights = binomialWeights(n, shared);
  let total = 0;
  for (let c = 0; c <= n; c++) {
    const own = passClean(p, n - c);
    total += (weights[c] as number) * passClean(p, c) * (1 - (1 - own) ** k);
  }
  return total;
}

/** Binomial(n, s) probabilities for 0..n, by the ratio of successive terms in log space. */
function binomialWeights(n: number, s: number): number[] {
  const w = new Array<number>(n + 1).fill(0);
  if (s <= 0) w[0] = 1;
  else if (s >= 1) w[n] = 1;
  else {
    let log = n * Math.log1p(-s);
    const odds = Math.log(s / (1 - s));
    for (let c = 0; c <= n; c++) {
      w[c] = Math.exp(log);
      log += Math.log((n - c) / (c + 1)) + odds;
    }
  }
  return w;
}

/**
 * The chance a zero-error plan passes on acts that come in groups of the given sizes, when a
 * group's acts share one outcome with probability `rho` (pairwise error correlation `rho`) and
 * are independent otherwise.
 */
export function passClustered(p: number, sizes: readonly number[], rho: number): number {
  return sizes.reduce((acc, m) => acc * (rho * p + (1 - rho) * passClean(p, m)), 1);
}

/** Uniformly sampled clean agreements needed so the bound on true error reaches the promise. */
export function agreementsNeeded(
  promise: number,
  disagreementShare: number,
  confirmedErrorMass: number,
  alpha = ALPHA,
): number {
  const room = (1 - promise - confirmedErrorMass) / (1 - disagreementShare);
  // 1 - 0.98 - 0.02 is 1.7e-17 in floating point, not zero: no room is no room.
  if (!(room > 1e-12)) return Number.POSITIVE_INFINITY;
  return Math.ceil(Math.log(alpha) / Math.log1p(-room));
}

export function historyTables(): void {
  const n = requiredActs(PROMISE);

  heading(
    `17. A holdout read more than once: ${n} clean acts at a ${pct(PROMISE, 0)} promise, several candidates`,
  );
  note(
    `Exact, no simulation. Each candidate gate is right on an act with probability p and is tested on the same ${n}-act holdout with no error allowed. An act's outcome is common to every candidate with the probability in the column head (candidates fail on the same hard cases) and independent otherwise; at 0% the candidates are independent attempts, at 100% they are one gate tried repeatedly. The cell is the chance that at least one candidate passes, which is the chance a gate no better than p is reported as having met the promise.`,
  );
  const SHARED = [0, 0.5, 0.9, 1] as const;
  table(
    ["precision p", "candidates", ...SHARED.map((s) => `${pct(s, 0)} of errors shared`)],
    [0.98, 0.97].flatMap((p) =>
      [1, 2, 5, 10, 20].map((k) => [
        pct(p, 0),
        k,
        ...SHARED.map((s) => pct(passAnyOf(k, p, n, s), 1)),
      ]),
    ),
  );
  note(
    `Reading it: one look is a 5% test (${pct(passClean(PROMISE, n), 1)} for a gate exactly at the promise). At least one of twenty independent candidates passes ${pct(passAnyOf(20, PROMISE, n, 0), 0)} of the time, and ${pct(passAnyOf(20, PROMISE, n, 0.5), 0)} when half their errors are shared. Recording the looks does not repair this and spending the 5% across them needs fresh rows for each, so a sealed holdout is read by one configuration and any later configuration that asks the same cases is told how many read them first. A second confirmation needs new cases.`,
  );

  heading(`18. Clustered acts in a planned sample: acts or groups as the unit`);
  note(
    `Exact, no simulation. A gate exactly at ${pct(PROMISE, 0)} is tested on ${n} acts with no error allowed. In the first column the acts are fifteen groups (fourteen of ten and one of nine: sessions, customers), and a group's acts share one outcome with probability rho and are independent otherwise, so rho is their pairwise error correlation. In the second the plan takes one act from each of ${n} groups. The cell is the chance the test passes: the false-qualification rate, which the plan states as ${pct(ALPHA, 0)}.`,
  );
  const sizes = [...Array.from({ length: 14 }, () => 10), 9];
  table(
    ["rho within a group", "149 acts in 15 groups", "one act from each of 149 groups"],
    [0, 0.2, 0.6, 1].map((rho) => [
      rho.toFixed(1),
      pct(passClustered(PROMISE, sizes, rho), 2),
      pct(passClean(PROMISE, n), 2),
    ]),
  );
  note(
    `Reading it: counting correlated acts as independent trials multiplies the false-qualification rate by ${(passClustered(PROMISE, sizes, 0.6) / passClean(PROMISE, n)).toFixed(1)} at rho = 0.6 and by ${(passClustered(PROMISE, sizes, 1) / passClean(PROMISE, n)).toFixed(0)} when a group's acts are one outcome. One act per group holds the stated level whatever rho is, and the claim is then about groups: precision over all acts also needs the groups' sizes to be representative. A gate file's plan defaults to one act per group, and a map that names no group claims its cases are independent.`,
  );

  heading(
    `19. Noisy historical labels at a ${pct(PROMISE, 0)} promise: what reviewing disagreements repairs`,
  );
  note(
    `Exact, no simulation. The recorded answer is wrong on a right act with probability f, and on the share m of the gate's own errors it is wrong the same way, so gate and record agree there. The ${n}-act zero-error test is read three ways: against the raw record; after a perfect blind re-review of every disagreement, which removes the record's false "wrong"s and leaves the gate's errors the record caught; and the truth, which no review of disagreements sees.`,
  );
  table(
    [
      "gate precision",
      "record wrong on a right act (f)",
      "gate errors the record repeats (m)",
      "P(pass), raw record",
      "P(pass), disagreements reviewed",
      "errors left invisible",
    ],
    [
      [1, 0.02, 0],
      [1, 0.05, 0],
      [0.98, 0.02, 0],
      [0.98, 0.02, 0.1],
      [0.98, 0.02, 0.5],
      [0.95, 0.02, 0.5],
    ].map(([theta, f, m]) => {
      const e = 1 - (theta as number);
      const raw = (theta as number) * (f as number) + e * (1 - (m as number));
      const reviewed = e * (1 - (m as number));
      return [
        pct(theta as number, 0),
        pct(f as number, 0),
        pct(m as number, 0),
        pct(passClean(1 - raw, n), 2),
        pct(passClean(1 - reviewed, n), 2),
        pct(e * (m as number), 2),
      ];
    }),
  );
  note(
    `A perfect gate fails the raw record almost always (${pct(passClean(1 - 0.02, n), 1)} at f = 2%), and reviewing disagreements restores it. The same review makes a gate at ${pct(0.98, 0)} pass ${pct(passClean(1 - 0.02 * 0.5, n), 0)} of the time when the record repeats half its errors, because those acts never enter the queue. Bounding the true error needs a uniform blind sample of the agreements as well:`,
  );
  const D = 0.03;
  table(
    ["error mass confirmed by review (b)", "clean agreements needed", "bound on true error"],
    [0, 0.005, 0.01, 0.015].map((b) => {
      const k = agreementsNeeded(PROMISE, D, b);
      return [
        pct(b, 1),
        k,
        `b + ${pct(1 - D, 0)}·(1 − ${ALPHA}^(1/${k})) = ${pct(b + (1 - D) * (1 - ALPHA ** (1 / k)), 2)}`,
      ];
    }),
  );
  note(
    `With disagreements on ${pct(D, 0)} of acts all reviewed, the bound on true error is b plus the agreement share times the exact one-sided ${pct(1 - ALPHA, 0)} bound from k clean uniformly drawn agreements. Reaching ${pct(1 - PROMISE, 0)} takes ${agreementsNeeded(PROMISE, D, 0)} of them when review confirmed no error and ${agreementsNeeded(PROMISE, D, 0.01)} when it confirmed 1%: about the size of the planned sample, on top of the disagreement reviews. So disagreement review is how errors in a record are found, and a planned sample with \`confirm-wrong\` is still how a gate is qualified.`,
  );
}
