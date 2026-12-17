import { rowsForPlan } from "../ledger/bars.ts";
import {
  describeBacktest,
  describeGrade,
  type GradeReading,
  REPORT_DEFAULTS,
} from "../ledger/evidence.ts";
import type { DecisionRecord, Mode } from "../ledger/ledger.ts";
import { isHoldout } from "../ledger/origin.ts";
import type { CalibrationProfile } from "../ledger/profile.ts";
import { type TrustClass, trustRegistry } from "../ledger/sources.ts";
import type { Action, QuestionKind, Verdict } from "../types.ts";
import { CliError, numberFlag, parseArgs, trustFlag } from "./args.ts";
import {
  byTime,
  type CommandResult,
  dec,
  describePlan,
  EVIDENCE_FLAGS,
  type EvidenceInput,
  evidenceInput,
  findGate,
  gateIdOf,
  groupEvidence,
  groupGates,
  isCombined,
  isFixed,
  loadLedger,
  msec,
  pct,
  requestIdOf,
  runCommand,
  table,
  usd,
} from "./common.ts";
import { type OfferedProfile, offered, offeredLine, readProfiles } from "./profile.ts";

export const TRAIL_USAGE = `Usage: ratchet trail [<ledger>] [--dir <dir>] [--lock <file>] [--gate <id>] [--request <id>] [--last <n>] [--target 0.98] [--min-estimated 30] [--trust <prefix>=<class> ...] [--profile <file> ...] [--min-support 30] [--json]

How was each decision reached? One section per request, oldest first: the question, the
strategy, every member answer it bought (an ensemble's votes, a cascade's tiers, a
sequential run's samples, a battery's rows), the pooled verdict, the ruling and the floor
that bounded it, what the application did, and the label when one has arrived.

  --dir <dir>        Read ledger.jsonl and, when present, gate.lock.json.
  --ledger <file>    Override the directory's ledger instead of giving <ledger>.
  --lock <file>      Use the locked gate, promise, plan, label sources and model pin.
  --gate <id>        Only this gate. Default: every gate, interleaved by time.
  --request <id>     One request, by request id or decision id (a prefix of at least 6
                     characters will do). Overrides --last.
  --last <n>         The newest n requests. Default 10.
  --target <p>       The promise each gate's grade is read against, as in "ratchet
                     report". Default 0.98.
  --min-estimated <n>  Labelled unselected rows an estimated grade needs. Default 30.
  --trust <p>=<c>    Read labels whose source starts <p> as trust class <c>, as in
                     "ratchet report". Repeatable. Only without a lock.
  --profile <file>   A calibration profile a bar may be graded borrowed from until the
                     rows under it grade estimated, as in "ratchet report". Repeatable.
  --min-support <n>  Labelled rows an act bar needs at or above it, as in "ratchet
                     report". Default 30.
  --json             JSON instead of text.

Member answers exist on rows written since members were recorded; older compound rows show
the pooled verdict alone. The act bar printed per gate is inferred from the recorded rulings
(between the highest go that was not acted on and the lowest that was), never from the
policy itself, which the ledger stores only as a hash. Each bar line ends with the grade of
the rows recorded under that policy: what kind of evidence stands behind it.
`;

export interface TrailMember {
  /** 1-based position in the order the answers were bought. */
  readonly index: number;
  /** A battery member's question id; a compound member's oracle id. */
  readonly name: string;
  /** A compound member's identity across rows (`MemberRecord.key`); battery members use name. */
  readonly key?: string;
  readonly oracle: string;
  readonly model?: string;
  /** The leading answer: yes or no, the chosen option, the most probable level. */
  readonly answer: string;
  /** p(yes) for a judge answer, so judge members can sit on one scale. */
  readonly pYes?: number;
  readonly confidence: number;
  readonly failedOpen: boolean;
  readonly error?: string;
  readonly cost: number;
  readonly latencyMs: number;
  /** What this answer did to the run: "settled", "escalated", "dropped". */
  readonly role?: string;
  /** A battery member's own inherited label. */
  readonly correct?: boolean;
}

export interface TrailOutcome {
  readonly at: string;
  readonly correct: boolean;
  readonly truth?: string | boolean;
  readonly source?: string;
  readonly note?: string;
}

/** One decision as the ledger lets it be read back: the ruling row plus the answers behind it. */
export interface TrailEntry {
  readonly id: string;
  readonly requestId: string;
  readonly at: string;
  readonly gate: string;
  readonly question: string;
  readonly kind: QuestionKind;
  readonly strategy: string;
  readonly oracle: string;
  readonly model?: string;
  readonly answer: string;
  readonly pYes?: number;
  readonly go: number;
  readonly confidence: number;
  readonly agreement: number;
  readonly soft: Action;
  readonly action: Action;
  readonly mode: Mode;
  readonly floor?: Action;
  /** Decided by a floor or an allowlist without an answer. */
  readonly fixed: boolean;
  readonly failedOpen: boolean;
  readonly error?: string;
  /** An act diverted to review as a blind audit. */
  readonly audited: boolean;
  /** The request's spend: the ruling row's cost plus its members' when they are rows. */
  readonly cost: number;
  readonly latencyMs: number;
  readonly tags: readonly string[];
  readonly stateHash: string;
  readonly trustedHash: string;
  readonly untrusted: readonly string[];
  readonly policyHash?: string;
  readonly evidenceVersion?: string;
  readonly members: readonly TrailMember[];
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly outcome?: TrailOutcome;
}

/** Where a gate's act bar must lie, read off the rulings it recorded under one policy hash. */
export interface InferredBar {
  readonly gate: string;
  readonly policyHash?: string;
  /** Answered, unfloored rows the inference used. */
  readonly rows: number;
  /** The highest go that was not acted on; the bar is above it. */
  readonly above?: number;
  /** The lowest go that was acted on; the bar is at or below it. */
  readonly atOrBelow?: number;
  /** False when some non-act row sits above an act row: the rulings do not fit one bar. */
  readonly consistent: boolean;
}

/** An inferred bar with the grade of the gate's rows recorded under its policy. */
export interface GradedBar extends InferredBar, GradeReading {}

export interface Trail extends Pick<EvidenceInput, "plan" | "model"> {
  readonly ledger: string;
  /** Decisions in the ledger (battery members not counted) before any filter. */
  readonly total: number;
  readonly gate?: string;
  /** The levers the grades were read with. */
  readonly target: number;
  readonly minEstimated: number;
  readonly labelTrust?: Readonly<Record<string, TrustClass>>;
  /** The profiles `--profile` offered, and the support a bar of a gate's own needed. */
  readonly profiles?: readonly OfferedProfile[];
  readonly minSupport?: number;
  readonly bars: readonly GradedBar[];
  readonly entries: readonly TrailEntry[];
}

export interface TrailOptions extends Omit<EvidenceInput, "path" | "gate" | "target"> {
  readonly gate?: string;
  readonly request?: string;
  readonly last?: number;
  /** The promise a bar's grade is read against. Default `REPORT_DEFAULTS.target`, as in `ratchet report`. */
  readonly target?: number;
  /** Labelled unselected rows an estimated grade needs. Default `REPORT_DEFAULTS.minEstimated`. */
  readonly minEstimated?: number;
  /** Trust classes laid over `DEFAULT_TRUST`, as `--trust` gives them. */
  readonly labelTrust?: Readonly<Record<string, TrustClass>>;
  /** Profiles a bar may be graded borrowed from until the rows under it grade estimated. */
  readonly profiles?: readonly CalibrationProfile[];
  /** Labelled rows an act bar needs at or above it. Default `REPORT_DEFAULTS.minSupport`. */
  readonly minSupport?: number;
}

const leading = (v: Verdict): string =>
  v.kind === "judge" ? (v.pYes >= 0.5 ? "yes" : "no") : v.kind === "pick" ? v.choice : v.level;

const pYesOf = (v: Verdict): { pYes: number } | Record<never, never> =>
  v.kind === "judge" ? { pYes: v.pYes } : {};

const extra = (r: DecisionRecord, key: string): unknown =>
  (r as unknown as Record<string, unknown>)[key];

function memberOfRow(index: number, r: DecisionRecord): TrailMember {
  return {
    index,
    name: r.questionId,
    oracle: r.oracle,
    ...(r.model !== undefined ? { model: r.model } : {}),
    answer: r.failedOpen ? "failed open" : leading(r.verdict),
    ...pYesOf(r.verdict),
    confidence: r.confidence,
    failedOpen: r.failedOpen,
    ...(r.error !== undefined ? { error: r.error } : {}),
    cost: r.cost,
    latencyMs: r.latencyMs,
    ...(r.outcome ? { correct: r.outcome.correct } : {}),
  };
}

/**
 * Which recorded member settled the run. Members say so themselves (`settled`); rows written
 * before they did are read from the strategy's detail, the same account the engine reads.
 */
function settledIndex(r: DecisionRecord, raw: readonly unknown[]): number | undefined {
  const marked = raw.findIndex(
    (m) => typeof m === "object" && m !== null && (m as Record<string, unknown>).settled === true,
  );
  if (marked >= 0) return marked;
  const detail = (extra(r, "detail") ?? {}) as Record<string, unknown>;
  if (r.strategy === "cascade" && typeof detail.tier === "number") return detail.tier;
  if (r.strategy === "sequential" && detail.settled === true) return raw.length - 1;
  return undefined;
}

/** Member answers recorded on a compound row, read loosely so hand-written rows cannot crash it. */
function membersOf(r: DecisionRecord): TrailMember[] {
  const raw = extra(r, "members");
  if (!Array.isArray(raw)) return [];
  const settled = settledIndex(r, raw);
  const out: TrailMember[] = [];
  raw.forEach((m: unknown, i: number) => {
    if (typeof m !== "object" || m === null) return;
    const o = m as Record<string, unknown>;
    const v = o.verdict as Verdict | undefined;
    if (!v || typeof v !== "object") return;
    const failedOpen = o.failedOpen === true;
    // Every cascade tier before the settling one was asked and passed the question on.
    const role = failedOpen
      ? "dropped"
      : settled === i
        ? "settled"
        : r.strategy === "cascade" && settled !== undefined && i < settled
          ? "escalated"
          : undefined;
    out.push({
      index: i + 1,
      name: typeof o.oracle === "string" ? o.oracle : "?",
      ...(typeof o.key === "string" ? { key: o.key } : {}),
      oracle: typeof o.oracle === "string" ? o.oracle : "?",
      ...(typeof o.model === "string" ? { model: o.model } : {}),
      answer: failedOpen ? "failed open" : leading(v),
      ...pYesOf(v),
      confidence: typeof v.confidence === "number" ? v.confidence : 0,
      failedOpen,
      ...(typeof o.error === "string" ? { error: o.error } : {}),
      cost: typeof o.cost === "number" ? o.cost : 0,
      latencyMs: typeof o.latencyMs === "number" ? o.latencyMs : 0,
      ...(role !== undefined ? { role } : {}),
    });
  });
  return out;
}

function entryOf(r: DecisionRecord, memberRows: readonly DecisionRecord[]): TrailEntry {
  const members =
    memberRows.length > 0 ? byTime(memberRows).map((m, i) => memberOfRow(i + 1, m)) : membersOf(r);
  const detail = extra(r, "detail");
  const o = r.outcome;
  return {
    id: r.id,
    requestId: requestIdOf(r),
    at: r.at,
    gate: gateIdOf(r),
    question: r.prompt,
    kind: r.kind,
    strategy: r.strategy,
    oracle: r.oracle,
    ...(r.model !== undefined ? { model: r.model } : {}),
    answer: r.failedOpen ? "failed open" : isFixed(r) ? "no answer bought" : leading(r.verdict),
    ...pYesOf(r.verdict),
    go: r.go,
    confidence: r.confidence,
    agreement: r.agreement,
    soft: r.soft,
    action: r.action,
    mode: r.mode === "enforce" ? "enforce" : "shadow",
    ...(r.floor !== undefined ? { floor: r.floor } : {}),
    fixed: isFixed(r),
    failedOpen: r.failedOpen,
    ...(r.error !== undefined ? { error: r.error } : {}),
    audited: r.tags.includes("audit"),
    cost: r.cost + memberRows.reduce((s, m) => s + m.cost, 0),
    latencyMs: r.latencyMs,
    tags: r.tags,
    stateHash: r.stateHash,
    trustedHash: r.trustedHash,
    untrusted: r.untrusted,
    ...(r.policyHash !== undefined ? { policyHash: r.policyHash } : {}),
    ...(r.evidenceVersion !== undefined ? { evidenceVersion: r.evidenceVersion } : {}),
    members,
    ...(detail && typeof detail === "object" && Object.keys(detail as object).length > 0
      ? { detail: detail as Record<string, unknown> }
      : {}),
    ...(o
      ? {
          outcome: {
            at: o.at,
            correct: o.correct,
            ...(o.truth !== undefined ? { truth: o.truth } : {}),
            ...(o.source !== undefined ? { source: o.source } : {}),
            ...(o.note !== undefined ? { note: o.note } : {}),
          },
        }
      : {}),
  };
}

/**
 * Every decision in the ledger as a trail entry, oldest first. A battery's combined row is
 * the entry and its member rows become its members; every other row is an entry of its own.
 */
export function buildTrail(rows: readonly DecisionRecord[]): TrailEntry[] {
  const key = (r: DecisionRecord) => `${gateIdOf(r)}\u0000${requestIdOf(r)}`;
  const combined = new Map<string, DecisionRecord>();
  for (const r of rows) if (isCombined(r)) combined.set(key(r), r);
  const members = new Map<string, DecisionRecord[]>();
  const decisions: DecisionRecord[] = [];
  for (const r of rows) {
    const k = key(r);
    if (!isCombined(r) && combined.has(k)) {
      const list = members.get(k);
      if (list) list.push(r);
      else members.set(k, [r]);
    } else decisions.push(r);
  }
  return byTime(decisions).map((r) => entryOf(r, members.get(key(r)) ?? []));
}

/**
 * The act bar each gate must have been using, from its rulings alone: above the highest go
 * the policy did not act on and at or below the lowest it did. Only answered rows with no
 * floor count, since a floor can move a ruling without the bar moving. One bar per policy
 * hash, so a changed policy shows as two bars rather than one inconsistent one.
 */
export function inferBars(entries: readonly TrailEntry[]): InferredBar[] {
  const groups = new Map<
    string,
    { gate: string; policyHash?: string; acts: number[]; held: number[] }
  >();
  for (const e of entries) {
    if (e.fixed || e.failedOpen || e.floor !== undefined) continue;
    const k = `${e.gate}\u0000${e.policyHash ?? ""}`;
    let g = groups.get(k);
    if (!g) {
      g = {
        gate: e.gate,
        ...(e.policyHash !== undefined ? { policyHash: e.policyHash } : {}),
        acts: [],
        held: [],
      };
      groups.set(k, g);
    }
    (e.soft === "act" ? g.acts : g.held).push(e.go);
  }
  return [...groups.values()].map((g) => {
    const above = g.held.length > 0 ? Math.max(...g.held) : undefined;
    const atOrBelow = g.acts.length > 0 ? Math.min(...g.acts) : undefined;
    return {
      gate: g.gate,
      ...(g.policyHash !== undefined ? { policyHash: g.policyHash } : {}),
      rows: g.acts.length + g.held.length,
      ...(above !== undefined ? { above } : {}),
      ...(atOrBelow !== undefined ? { atOrBelow } : {}),
      consistent: above === undefined || atOrBelow === undefined || above < atOrBelow,
    };
  });
}

/** Select and order the entries a command line asked for. Pure. */
export function selectTrail(
  ledger: string,
  rows: readonly DecisionRecord[],
  opts: TrailOptions,
): Trail {
  let scoped = rows;
  if (opts.gate !== undefined) {
    // A gate id keeps its battery members (they share the id); a member key "<gate>/<q>" or an
    // unknown name goes through findGate, which lists the gates there are.
    const gate = opts.gate;
    scoped = rows.filter((r) => gateIdOf(r) === gate);
    if (scoped.length === 0) scoped = findGate(groupGates(rows), gate, "trail").rows;
  }
  const all = buildTrail(scoped);
  let entries = all;
  if (opts.request !== undefined) {
    const needle = opts.request;
    if (needle.length < 6) throw new CliError("--request needs at least 6 characters", "trail");
    entries = all.filter((e) => e.requestId.startsWith(needle) || e.id.startsWith(needle));
    if (entries.length === 0)
      throw new CliError(`no request or decision starts with "${needle}"`, "trail");
  } else if (opts.last !== undefined && entries.length > opts.last) {
    entries = entries.slice(entries.length - opts.last);
  }
  const target = opts.plan?.target ?? opts.target ?? REPORT_DEFAULTS.target;
  const minEstimated = opts.minEstimated ?? REPORT_DEFAULTS.minEstimated;
  const trust = trustRegistry(opts.labelTrust);
  const profiles = opts.profiles;
  const minSupport = opts.minSupport ?? REPORT_DEFAULTS.minSupport;
  const gates = groupGates(scoped).filter((g) => g.memberOf === undefined);
  // Each bar is graded on its own policy's rows, so a changed bar does not inherit the old
  // one's evidence: its planned sample, like its bar, starts with its policy.
  const inferred = inferBars(opts.configuration ? buildTrail(rowsForPlan(scoped, opts)) : all);
  // A wholly floored or failed-open holdout has no inferred bar. It still owes a readout,
  // even when the request filter hides all of its entries.
  for (const g of gates) {
    if (!opts.configuration && !g.rows.some(isHoldout)) continue;
    const policyHash = opts.configuration?.policyHash ?? g.rows.at(-1)?.policyHash;
    if (!inferred.some((b) => b.gate === g.key && b.policyHash === policyHash)) {
      inferred.push({
        gate: g.key,
        ...(policyHash !== undefined ? { policyHash } : {}),
        rows: 0,
        consistent: true,
      });
    }
  }
  const bars = inferred.map((b) => {
    const rows = gates.find((g) => g.key === b.gate)?.rows ?? [];
    const current =
      opts.configuration !== undefined ||
      (rows.some(isHoldout) && rows.at(-1)?.policyHash === b.policyHash);
    const group = {
      key: b.gate,
      gateId: b.gate,
      rows: current ? rows : rows.filter((r) => r.policyHash === b.policyHash),
    };
    const { grade, backtest } = groupEvidence(group, trust, {
      ...opts,
      target,
      minEstimated,
      minSupport,
      gateHistory: rows,
    });
    return {
      ...b,
      grade,
      ...(backtest !== undefined ? { backtest } : {}),
    };
  });
  return {
    ledger,
    total: all.length,
    ...(opts.gate !== undefined ? { gate: opts.gate } : {}),
    target,
    ...(opts.plan !== undefined ? { plan: opts.plan } : {}),
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    minEstimated,
    ...(opts.labelTrust !== undefined ? { labelTrust: opts.labelTrust } : {}),
    ...(profiles !== undefined ? { profiles: offered(profiles), minSupport } : {}),
    bars,
    entries,
  };
}

const short = (id: string): string => id.slice(0, 8);

const answerWith = (answer: string, pYes: number | undefined, confidence: number): string =>
  pYes !== undefined ? `${answer} (${dec(pYes, 2)})` : `${answer} (${dec(confidence, 2)})`;

function describeBar(b: GradedBar): string {
  const where =
    b.above !== undefined && b.atOrBelow !== undefined
      ? `above ${dec(b.above)} and at or below ${dec(b.atOrBelow)}`
      : b.atOrBelow !== undefined
        ? `at or below ${dec(b.atOrBelow)} (nothing was held)`
        : b.above !== undefined
          ? `above ${dec(b.above)} (nothing was acted on)`
          : "unknown (no answered rows)";
  const policy = b.policyHash !== undefined ? ` under policy ${short(b.policyHash)}` : "";
  const warn = b.consistent ? "" : "; the rulings do not fit one bar";
  return `${b.gate}: act bar ${where}${policy}, from ${b.rows} rows${warn}; ${describeGrade(b.grade)}`;
}

function describeDetail(e: TrailEntry): string | undefined {
  const d = e.detail;
  if (!d) return undefined;
  if (e.strategy === "cascade") {
    const tier = typeof d.tier === "number" ? d.tier + 1 : undefined;
    const label = typeof d.tierLabel === "string" ? ` "${d.tierLabel}"` : "";
    const esc = typeof d.escalations === "number" ? d.escalations : 0;
    return `settled at tier ${tier ?? "?"}${label} after ${esc} escalation${esc === 1 ? "" : "s"}, ${d.pooled === true ? "tiers pooled" : "settling tier's answer kept"}`;
  }
  if (e.strategy === "sequential") {
    const traj = Array.isArray(d.trajectory)
      ? (d.trajectory as number[]).map((x) => dec(x, 2))
      : [];
    return `${d.samples ?? "?"} samples, ${d.settled === true ? "settled" : "ran out of samples"}; confidence ${traj.join(" > ")}`;
  }
  if (e.strategy === "ensemble") {
    return `${d.pooled ?? "?"} answers pooled, ${d.dropped ?? 0} dropped, correlation ${dec(typeof d.correlation === "number" ? d.correlation : 0, 2)}`;
  }
  if (e.strategy === "battery") {
    return `${d.members ?? e.members.length} members combined by ${d.combine ?? "?"}`;
  }
  // The bar's source has a line of its own.
  const rest = Object.entries(d).filter(([k]) => k !== "barSource");
  if (rest.length === 0) return undefined;
  return rest
    .map(([k, v]) => `${k} ${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
    .join(", ");
}

/** The profile a borrowed bar came from, as the row's detail names it. */
function barSourceOf(e: TrailEntry): string | undefined {
  const source = e.detail?.barSource;
  const hash =
    typeof source === "object" && source !== null
      ? (source as Record<string, unknown>).profileHash
      : undefined;
  return typeof hash === "string" ? hash : undefined;
}

function renderEntry(e: TrailEntry): string[] {
  const out: string[] = [];
  const applied = e.action === e.soft ? `${e.soft}` : `soft ${e.soft}, applied ${e.action}`;
  const audit = e.audited ? ", blind audit" : "";
  out.push(`## ${e.at} · ${e.gate} · ${applied} (${e.mode}${audit})`, "");
  out.push(e.question);
  const head = [
    e.strategy === "single" || e.oracle.startsWith(`${e.strategy}(`)
      ? e.oracle
      : `${e.strategy} · ${e.oracle}`,
    ...(e.model !== undefined && e.model !== e.oracle ? [e.model] : []),
    answerWith(e.answer, e.pYes, e.confidence),
    `go ${dec(e.go)}`,
    ...(e.members.length > 1 ? [`agreement ${dec(e.agreement, 2)}`] : []),
    usd(e.cost),
    msec(e.latencyMs),
  ];
  out.push(head.join(" · "));
  const detail = describeDetail(e);
  if (detail) out.push(detail);
  const source = barSourceOf(e);
  if (source !== undefined) out.push(`bar borrowed from profile ${short(source)}`);
  if (e.fixed)
    out.push(
      `fixed by ${e.strategy === "bypass" ? "an allowlist" : "a floor"}: no answer was bought`,
    );
  else if (e.floor !== undefined) out.push(`floor ${e.floor} bounded the ruling`);
  if (e.failedOpen) out.push(`failed open${e.error !== undefined ? `: ${e.error}` : ""}`);
  if (e.members.length > 0) {
    out.push("");
    out.push(
      table(
        ["#", "member", "answer", "confidence", "cost", "latency", "note"],
        e.members.map((m) => [
          String(m.index),
          m.model !== undefined && m.model !== m.name ? `${m.name} (${m.model})` : m.name,
          m.failedOpen ? "failed open" : answerWith(m.answer, m.pYes, m.confidence),
          m.failedOpen ? "-" : dec(m.confidence, 2),
          usd(m.cost),
          msec(m.latencyMs),
          [
            ...(m.role !== undefined ? [m.role] : []),
            ...(m.correct === true ? ["right"] : m.correct === false ? ["wrong"] : []),
            ...(m.error !== undefined ? [m.error] : []),
          ].join(", ") || "-",
        ]),
      ),
    );
  }
  out.push("");
  const prov = [
    `state ${short(e.stateHash)}`,
    ...(e.trustedHash !== e.stateHash ? [`trusted ${short(e.trustedHash)}`] : []),
    ...(e.untrusted.length > 0 ? [`untrusted ${e.untrusted.join(", ")}`] : []),
    `request ${short(e.requestId)}`,
    `decision ${short(e.id)}`,
    ...(e.evidenceVersion !== undefined ? [`evidence ${e.evidenceVersion}`] : []),
    ...(e.tags.length > 0 ? [`tags ${e.tags.join(", ")}`] : []),
  ];
  out.push(prov.join(" · "));
  if (e.outcome) {
    const o = e.outcome;
    const truth = o.truth !== undefined ? `, truth ${String(o.truth)}` : "";
    const source = o.source !== undefined ? ` (${o.source})` : "";
    const note = o.note !== undefined ? `: ${o.note}` : "";
    out.push(`label ${o.correct ? "right" : "wrong"}${truth}${source} at ${o.at}${note}`);
  } else out.push("unlabelled");
  out.push("");
  return out;
}

export function renderTrail(t: Trail): string {
  const out: string[] = [];
  out.push(`# ratchet trail: ${t.ledger}`, "");
  const scope = t.gate !== undefined ? ` of gate ${t.gate}` : "";
  const shown =
    t.entries.length === t.total
      ? `All ${t.total} decisions${scope}`
      : `${t.entries.length} of ${t.total} decisions${scope}`;
  out.push(
    `${shown}, oldest first. Judge answers show p(yes); pick and rate answers show the leading probability.`,
  );
  const bars = t.gate !== undefined ? t.bars.filter((b) => b.gate === t.gate) : t.bars;
  if (bars.length > 0) {
    const trusted = Object.entries(t.labelTrust ?? {});
    const read =
      trusted.length > 0
        ? `, labels read with --trust ${trusted.map(([p, c]) => `${p}=${c}`).join(", ")}`
        : "";
    out.push(
      "",
      `Grades are read against a ${pct(t.target)} promise; estimated needs ${t.minEstimated} labelled unselected rows${read}.`,
      ...(t.plan ? [`${describePlan(t.plan, t.model)}.`] : []),
      ...(t.profiles !== undefined
        ? [
            `${offeredLine(t.profiles)} A gate borrows until the rows under its bar grade estimated.`,
          ]
        : []),
      "",
    );
    for (const b of bars) {
      out.push(`- ${describeBar(b)}`);
      if (b.backtest && b.grade.kind !== "backtested")
        out.push(`  - ${describeBacktest(b.backtest)}`);
    }
  }
  out.push("");
  for (const e of t.entries) out.push(...renderEntry(e));
  return `${out.join("\n").trimEnd()}\n`;
}

export function trail(argv: readonly string[]): Promise<CommandResult> {
  return runCommand("trail", async () => {
    const p = parseArgs(
      argv,
      {
        values: [
          ...EVIDENCE_FLAGS,
          "gate",
          "request",
          "last",
          "target",
          "min-estimated",
          "min-support",
        ],
        booleans: ["json", "help"],
        lists: ["trust", "profile"],
      },
      "trail",
    );
    if (p.booleans.has("help")) return { exitCode: 0, output: TRAIL_USAGE };
    const { path, ...input } = await evidenceInput(p, "trail");
    const request = p.values.get("request");
    const last = numberFlag(p, "last", { min: 1, integer: true }, "trail") ?? 10;
    const minEstimated = numberFlag(p, "min-estimated", { min: 1, integer: true }, "trail");
    const labelTrust = trustFlag(p, "trail");
    const minSupport = numberFlag(p, "min-support", { min: 1, integer: true }, "trail");
    const profiles = await readProfiles(p, "trail");
    const rows = await loadLedger(path, "trail");
    const t = selectTrail(path, rows, {
      ...input,
      ...(request !== undefined ? { request } : {}),
      last,
      ...(minEstimated !== undefined ? { minEstimated } : {}),
      ...(labelTrust !== undefined ? { labelTrust } : {}),
      ...(profiles !== undefined ? { profiles } : {}),
      ...(minSupport !== undefined ? { minSupport } : {}),
    });
    const output = p.booleans.has("json") ? `${JSON.stringify(t, null, 2)}\n` : renderTrail(t);
    return { exitCode: 0, output };
  });
}
