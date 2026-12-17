import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type DecisionRecord,
  type FirstAppendStamp,
  JsonlLedger,
  MemoryLedger,
} from "../src/ledger/ledger.ts";

function row(id: string, gateId = "g"): DecisionRecord {
  return {
    id,
    at: "2026-12-17T00:00:00.000Z",
    gateId,
    requestId: id,
    questionId: "q",
    kind: "judge",
    prompt: "OK?",
    questionHash: "0000000000000000",
    stateHash: "0000000000000000",
    trustedHash: "0000000000000000",
    untrusted: [],
    oracle: "fixture",
    strategy: "single",
    verdict: { kind: "judge", questionId: "q", pYes: 0.99, confidence: 0.99 },
    go: 0.99,
    confidence: 0.99,
    agreement: 1,
    soft: "act",
    action: "review",
    mode: "shadow",
    cost: 0,
    latencyMs: 1,
    failedOpen: false,
    tags: [],
  };
}

function stamp(key: string, gateId = "g"): FirstAppendStamp {
  return {
    key,
    token: key,
    matches: (r) => r.gateId === gateId,
    apply: (r) => ({ ...r, detail: { ...r.detail, [key]: r.id } }),
  };
}

const dirs: string[] = [];
async function directory() {
  const dir = await mkdtemp(join(process.cwd(), "ratchet-stamps-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe.each(["memory", "jsonl"] as const)("first matching append on %s", (kind) => {
  async function writer() {
    return kind === "memory"
      ? new MemoryLedger()
      : new JsonlLedger(join(await directory(), "ledger.jsonl"));
  }

  it("matches the original, composes in registration order and consumes each stamp once", async () => {
    const ledger = await writer();
    ledger.stampFirstAppend(stamp("gate"));
    ledger.stampFirstAppend(stamp("other", "other"));
    ledger.stampFirstAppend({
      ...stamp("question"),
      matches: (r) => r.questionId === "q" && r.detail?.gate === undefined,
      apply: (r, original) => ({
        ...r,
        detail: { ...r.detail, question: [r.detail?.gate, original.detail?.strategy] },
      }),
    });
    const first = { ...row("a"), detail: { strategy: "kept" } };
    await ledger.append(first);
    await ledger.label("a", { at: first.at, correct: true });
    await ledger.append(row("b"));
    await ledger.append(row("c", "other"));
    await ledger.append(row("d", "other"));
    expect(first.detail).toEqual({ strategy: "kept" });
    const details = [
      { strategy: "kept", gate: "a", question: ["a", "kept"] },
      undefined,
      { other: "c" },
      undefined,
    ];
    expect((await ledger.all()).map((r) => r.detail)).toEqual(details);
    if (ledger instanceof JsonlLedger) {
      expect((await new JsonlLedger(ledger.path).all()).map((r) => r.detail)).toEqual(details);
    }
  });

  it("reserves by call order even with writes in flight, and reuses only pending keys", async () => {
    const ledger = await writer();
    const append = ledger.append.bind(ledger);
    const before = append(row("before"));
    expect(ledger.stampFirstAppend(stamp("start"))).toBe("start");
    expect(ledger.stampFirstAppend({ ...stamp("ignored"), key: "start" })).toBe("start");
    const first = append(row("first"));
    expect(ledger.stampFirstAppend({ ...stamp("next"), key: "start" })).toBe("next");
    await Promise.all([before, first, append(row("second")), append(row("third"))]);
    expect((await ledger.all()).map((r) => r.detail)).toEqual([
      undefined,
      { start: "first" },
      { next: "second" },
      undefined,
    ]);
  });

  it("leaves a stamp registered during an append for the following row", async () => {
    const ledger = await writer();
    ledger.stampFirstAppend({
      ...stamp("start"),
      apply: (r) => {
        ledger.stampFirstAppend({ ...stamp("later"), key: "start" });
        return r;
      },
    });
    await ledger.append(row("a"));
    await ledger.append(row("b"));
    expect((await ledger.all()).map((r) => r.detail)).toEqual([undefined, { later: "b" }]);
  });
});

it("a failed JSONL append loses its proof instead of moving it to the next row", async () => {
  const missing = join(await directory(), "missing");
  const ledger = new JsonlLedger(join(missing, "ledger.jsonl"));
  ledger.stampFirstAppend(stamp("start"));
  await expect(ledger.append(row("lost"))).rejects.toMatchObject({ code: "ENOENT" });
  await mkdir(missing);
  await ledger.append(row("later"));
  expect(await ledger.all()).toEqual([row("later")]);
});
