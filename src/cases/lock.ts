import type { Engine } from "../engine.ts";
import type { Gate } from "../gate.ts";
import { hashState } from "../ledger/ledger.ts";
import type { RolloutCheckpoint } from "../rollout.ts";
import { type AnswerClass, type CaseSelection, SELECTION_KINDS } from "./case.ts";
import type { GateFile } from "./files.ts";
import { type CompiledGate, compileGateFile, hashGateFile, parseGateFile } from "./gatefile.ts";
import { placeholders } from "./validate.ts";

export const LOCK_SCHEMA = "ratchet.lock/1";

export interface GateApproval {
  readonly approvedBy?: string;
  /** Counts of the development cases shown for approval, including those still awaiting labels. */
  readonly selections: readonly (CaseSelection & {
    readonly cases: number;
    readonly fitRows: number;
  })[];
  readonly answers: Readonly<Record<AnswerClass, number>>;
  readonly groupsDeclared: boolean;
  readonly withoutGroup: number;
  readonly holdout: number;
  /**
   * How the approved bar was chosen: `exact` from the preset edges whose grouped exact bound keeps
   * the promise (the edge with the best odds of passing the planned test; in locks written before
   * that rule, the fixed-sequence bar), `fitted` by the Wilson scan when no edge kept it (and in
   * older locks), `manual` by `--act-above`, which has no fit rows. The gate itself holds the
   * approved threshold.
   */
  readonly bar: {
    readonly method: "exact" | "fitted" | "manual";
    readonly rows: number;
    readonly sources: Readonly<Record<"blind" | "census", number>>;
  };
}

export interface GateLock {
  readonly schema: typeof LOCK_SCHEMA;
  readonly gate: GateFile;
  readonly evidenceVersion: string;
  readonly frozenAt: string;
  /** Exact model on development decisions. Absent when there was no recorded model. */
  readonly pin?: string;
  readonly approval: GateApproval;
  readonly checkpoint: RolloutCheckpoint;
}

type ObjectValue = Record<string, unknown>;
const record = (v: unknown): v is ObjectValue =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const text = (s: unknown): s is string => typeof s === "string" && s.trim() !== "";

function approval(value: unknown): value is GateApproval {
  if (!record(value)) return false;
  const { approvedBy, selections, answers, groupsDeclared, withoutGroup, holdout, bar } = value;
  return (
    (approvedBy === undefined || text(approvedBy)) &&
    Array.isArray(selections) &&
    selections.every(
      (s) =>
        record(s) &&
        SELECTION_KINDS.some((k) => k === s.kind) &&
        count(s.cases) &&
        count(s.fitRows) &&
        s.fitRows <= s.cases &&
        (s.population === undefined || text(s.population)),
    ) &&
    record(answers) &&
    [answers.blind, answers.census, answers.moment, answers.consequence].every(count) &&
    typeof groupsDeclared === "boolean" &&
    count(withoutGroup) &&
    count(holdout) &&
    record(bar) &&
    (bar.method === "exact" || bar.method === "fitted" || bar.method === "manual") &&
    count(bar.rows) &&
    record(bar.sources) &&
    count(bar.sources.blind) &&
    count(bar.sources.census) &&
    bar.rows === bar.sources.blind + bar.sources.census &&
    bar.rows === selections.reduce((n, s) => n + s.fitRows, 0) &&
    (bar.method === "manual" ? bar.rows === 0 : bar.rows > 0)
  );
}

/** Locks start at checkpoint format 3. Rollout itself verifies the proof against the ledger. */
function checkpoint(v: unknown): v is RolloutCheckpoint {
  if (
    !record(v) ||
    v.format !== 3 ||
    typeof v.rejected !== "boolean" ||
    typeof v.scopeHash !== "string" ||
    !/^[0-9a-f]{16}$/.test(v.scopeHash) ||
    !(v.afterId === null || text(v.afterId))
  )
    return false;
  const keys = Object.keys(v).sort().join(",");
  const basic = "afterId,format,mode,rejected,scopeHash";
  if (v.mode === "shadow") {
    return (
      keys === basic ||
      (keys === "afterId,emptyAnchor,format,mode,rejected,scopeHash" &&
        v.afterId === null &&
        typeof v.emptyAnchor === "string" &&
        /^[0-9a-f]{32}$/.test(v.emptyAnchor))
    );
  }
  const a = v.accepted;
  return (
    v.mode === "enforce" &&
    !v.rejected &&
    v.afterId !== null &&
    keys === `accepted,${basic}` &&
    record(a) &&
    Object.keys(a).sort().join(",") === "from,sample" &&
    (a.from === null || text(a.from)) &&
    Array.isArray(a.sample) &&
    a.sample.length > 0 &&
    a.sample.every(text) &&
    new Set(a.sample).size === a.sample.length
  );
}

/** The evidence version deliberately omits the bar and plan. Check the whole file too so an
 * accidental edit to either, the freeze instant or the checkpoint cannot silently move the
 * evidence boundary. This detects edits, it does not authenticate the approver. */
function checksum(lock: GateLock): string {
  return hashState(
    JSON.stringify(lock, (_, v: unknown) =>
      record(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
    ),
  );
}

function checked(value: unknown): GateLock {
  if (!record(value) || value.schema !== LOCK_SCHEMA) throw new Error(`Expected ${LOCK_SCHEMA}`);
  const gate = parseGateFile(value.gate);
  const evidenceVersion = hashGateFile(gate);
  if (evidenceVersion !== value.evidenceVersion)
    throw new Error("Lock evidenceVersion does not match its gate");
  if (placeholders(gate).length) throw new Error("A locked gate cannot contain placeholders");
  const { frozenAt, pin } = value;
  if (
    !text(frozenAt) ||
    !Number.isFinite(Date.parse(frozenAt)) ||
    new Date(frozenAt).toISOString() !== frozenAt
  )
    throw new Error("Invalid lock frozenAt instant");
  if (pin !== undefined && !text(pin)) throw new Error("Invalid lock model pin");
  if (!approval(value.approval)) throw new Error("Invalid lock approval");
  if (!checkpoint(value.checkpoint)) throw new Error("Invalid rollout checkpoint in lock");
  return {
    schema: LOCK_SCHEMA,
    gate,
    evidenceVersion,
    frozenAt,
    ...(pin !== undefined ? { pin } : {}),
    approval: value.approval,
    checkpoint: value.checkpoint,
  };
}

/** Read the file as text or parsed JSON. The checksum belongs to the wire format only. */
export function parseLock(data: unknown): GateLock {
  const raw: unknown = typeof data === "string" ? JSON.parse(data) : data;
  if (!record(raw)) throw new Error("Expected a gate lock object");
  const lock = checked(raw);
  if (raw.checksum !== checksum(lock) || Object.keys(raw).length !== Object.keys(lock).length + 1) {
    throw new Error("Gate lock checksum mismatch. Restore the approved file.");
  }
  return lock;
}

export function serializeLock(lock: GateLock): string {
  const data = checked(lock);
  return `${JSON.stringify({ ...data, checksum: checksum(data) }, null, 2)}\n`;
}

/** Start in shadow even for an enforce checkpoint. Call gate.rollout.evaluate() on the
 * original ledger before serving traffic so only a verified sample can restore enforcement. */
export function gateFromLock(
  engine: Engine,
  lock: GateLock,
): { gate: Gate; project: CompiledGate["project"] } {
  const { gate, pin, checkpoint } = checked(lock);
  const { spec, project } = compileGateFile(gate, pin === undefined ? {} : { pin });
  return {
    gate: engine.gate({ ...spec, rollout: { ...spec.rollout, checkpoint } }),
    project,
  };
}
