import { describe, expect, it } from "vitest";
import { agreementsNeeded, passAnyOf, passClean, passClustered } from "../sim/history.ts";
import { requiredActs } from "../src/acceptance.ts";
import { rng } from "../src/math.ts";

const P = 0.98;
const N = requiredActs(P);

describe("what imported history can prove (sim/history.ts)", () => {
  it("one look at a holdout is the plan's 5% test, and repeated looks are not", () => {
    expect(N).toBe(149);
    expect(passClean(P, N)).toBeCloseTo(0.0493, 4);
    // Independent candidates: 1 - (1 - q)^k.
    for (const k of [1, 5, 10, 20]) {
      expect(passAnyOf(k, P, N, 0)).toBeCloseTo(1 - (1 - passClean(P, N)) ** k, 10);
    }
    expect(passAnyOf(20, P, N, 0)).toBeCloseTo(0.6361, 3);
    // Candidates that share every error are one gate: no gain from trying again.
    expect(passAnyOf(20, P, N, 1)).toBeCloseTo(passClean(P, N), 10);
    // Sharing errors only lowers the inflation; it never removes it short of 100%.
    expect(passAnyOf(20, P, N, 0.5)).toBeGreaterThan(passAnyOf(20, P, N, 0.9));
    expect(passAnyOf(20, P, N, 0.9)).toBeGreaterThan(passClean(P, N));
  });

  it("the shared-error formula matches a seeded simulation", () => {
    const rand = rng(20261217);
    const k = 5;
    const shared = 0.5;
    const runs = 20000;
    let passes = 0;
    for (let run = 0; run < runs; run++) {
      const clean = new Array<boolean>(k).fill(true);
      for (let act = 0; act < N; act++) {
        if (rand() < shared) {
          if (rand() >= P) clean.fill(false);
        } else {
          for (let c = 0; c < k; c++) if (rand() >= P) clean[c] = false;
        }
      }
      if (clean.some(Boolean)) passes++;
    }
    // 20,000 runs give a standard error of 0.0026 at this rate; allow about 4.5 of them.
    expect(Math.abs(passes / runs - passAnyOf(k, P, N, shared))).toBeLessThan(0.012);
  });

  it("clustered acts break the stated level and one act per group restores it", () => {
    const sizes = [...Array.from({ length: 14 }, () => 10), 9];
    expect(passClustered(P, sizes, 0)).toBeCloseTo(passClean(P, N), 10);
    expect(passClustered(P, sizes, 0.2)).toBeCloseTo(0.0882, 3);
    expect(passClustered(P, sizes, 0.6)).toBeCloseTo(0.265, 3);
    expect(passClustered(P, sizes, 1)).toBeCloseTo(P ** 15, 10);
    const single = Array.from({ length: N }, () => 1);
    for (const rho of [0, 0.2, 0.6, 1]) {
      expect(passClustered(P, single, rho)).toBeCloseTo(passClean(P, N), 10);
    }
  });

  it("bounding true error after reviewing disagreements needs about a plan's worth of agreements", () => {
    expect(agreementsNeeded(P, 0.03, 0)).toBe(144);
    expect(agreementsNeeded(P, 0.03, 0.005)).toBe(193);
    expect(agreementsNeeded(P, 0.03, 0.01)).toBe(290);
    expect(agreementsNeeded(P, 0.03, 0.015)).toBe(580);
    // Review that already confirmed the whole error budget leaves nothing to bound.
    expect(agreementsNeeded(P, 0.03, 0.02)).toBe(Number.POSITIVE_INFINITY);
  });
});
