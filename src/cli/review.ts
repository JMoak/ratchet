import { join } from "node:path";
import { isPlannedAct, resolvePlan } from "../acceptance.ts";
import { compileGateFile, parseGateFile } from "../cases/gatefile.ts";
import { gateFromLock, parseLock } from "../cases/lock.ts";
import { refereeNominations } from "../cases/referee.ts";
import { Engine } from "../engine.ts";
import { actWasRight, inferGoIsYes, recordedGoIsYes } from "../ledger/calibration.ts";
import { describeBacktest } from "../ledger/evidence.ts";
import { type LabelReading, readLabel } from "../ledger/labels.ts";
import {
  type DecisionRecord,
  hashQuestion,
  inheritOutcome,
  isMemberOf,
  isTargetedLabel,
  JsonlLedger,
  labelHistory,
  type Outcome,
  type ReviewQueue,
} from "../ledger/ledger.ts";
import { DEV_TAG, isHoldout } from "../ledger/origin.ts";
import type { TrustFilter } from "../ledger/sources.ts";
import { leadMatches } from "../ledger/truth.ts";
import { rng, shuffled } from "../math.ts";
import { RuleOracle } from "../oracles/rules.ts";
import { hashPolicy } from "../policy.ts";
import type { Question } from "../types.ts";
import {
  CliError,
  ledgerPath,
  numberFlag,
  type Parsed,
  parseArgs,
  requiredString,
} from "./args.ts";
import {
  type CommandResult,
  findGate,
  groupEvidence,
  groupGates,
  loadLedger,
  readRows,
  runCommand,
} from "./common.ts";
import { readJsonFile, WORKDIR_FILES, workdirFlags, workdirPath } from "./workdir.ts";

export const REVIEW_USAGE = `Usage: ratchet review <ledger> --gate <id> [--sample 20] [--seed <n>] [--reviewer <name>] [--denied | --audits | --adjudicate | --nominated]
       ratchet review --dir <dir> --nominated [--sample 20] [--seed <n>] [--reviewer <name>]
       ratchet review --dir <dir> --planned [--reviewer <name>]

Blind review: each item shows the question the gate asks and the state the oracle saw.
Any comparison with the model's verdict or an earlier label waits until the session ends,
so neither can steer the next answer. The planned queue shows label counts only.

By default, review draws a uniform random sample of one gate's decisions. The sample
is drawn by the seed, never chosen by hand: a hand-picked review would be
a selected sample, not evidence. Rows you or anyone already reviewed are not drawn again,
except rows reviewed only through a targeted queue (--denied or --nominated). They stay
in the uniform draw and are asked again when it draws them.

Each answer is written to the ledger as it is given, with the queue it came through, so
stopping, a closed terminal or a crash keeps every answer given so far. Review needs a
terminal: a blind label is a person's, so answers are never read from a pipe or a file.

  --gate <id>          The gate to review: a judge gate whose ledger kept its states
                       (Engine keepState). Required with a positional ledger.
  --dir <dir>          Read ledger.jsonl and the gate id from gate.json for nominations
                       or gate.lock.json for planned review. Override files with --ledger
                       and, for a frozen gate, --lock.
  --sample <n>         How many to draw this session. Default 20.
  --seed <n>           Seed of the draw. Default: the current time, printed so the draw
                       can be repeated.
  --reviewer <name>    Recorded with each label as review:blind:<name>.
  --nominated          Draw uniformly among rows where a referee contradicted the gate
                       or the record. This targeted queue finds errors. Its labels alone
                       cannot fit a bar. Use --dir for pick options or rating levels.
  --planned            Review missing labels in sample order, sealed holdout first,
                       then decisions made since the freeze. The frozen plan fixes
                       both draws, so --sample and --seed are ignored. Only label
                       counts are shown at the end of the session.
  --denied             Review every unreviewed row whose label says acting was wrong (a
                       denial), in ledger order, instead of a random sample (--sample and
                       --seed are then ignored). The label is read through the row's own
                       polarity, so on a gate whose question is "does this need action?"
                       a denial is a yes. Denials are rare and often judge the moment
                       rather than the call. This is a targeted queue: its rows are chosen
                       by the label on them, so a label given here corrects a row that has
                       another trusted label and counts for nothing on a row that has none
                       (no bar is fitted on it and no grade reads it). It can only move
                       labels toward acting, so pair it with the uniform sample, which
                       still draws these rows.
  --audits             Review every unreviewed blind audit (rows tagged audit: acts an
                       enforcing gate diverted to review at random), in ledger order. They
                       are the labels that can demote an enforcing gate.
  --adjudicate         Review every act whose label, read under the confirm-wrong rule,
                       awaits a second review or a tie-break, in ledger order, except acts
                       you have already labelled (--sample and --seed are then ignored).
                       Needs --reviewer: a second review is a vote only from a reviewer who
                       can be told apart from the first. Labels count as an acceptance plan
                       reads them by default (blind, census and unsourced labels).

Answer the question: y (yes), n (no), s (skip, not recorded) or q (stop and keep what you
answered). For pick or rate, enter the number of the option or level. Your answer is
the row's truth for that question. A battery asks each member's
question in turn and records each answer as that member's own truth; the battery's truth is
the OR of them for an "any" battery and the AND for an "all" one, and otherwise one last
question asks whether acting on the row was right. A review replaces the row's label, the
earlier one is kept in its note, and the ledger's history keeps both.
`;

/** The terminal a review runs in. `ask` resolves undefined when input ends. */
export interface ReviewIo {
  print(text: string): void;
  ask(prompt: string): Promise<string | undefined>;
}

export const REVIEW_SOURCE = "review:blind";

/**
 * Why a review without a terminal is refused. `bin/ratchet.ts` hands `review` a terminal only
 * when stdin is one, so this is also what a script, or an agent holding the shell, is told when
 * it pipes answers in: `review:blind` is trusted because a person gave the answer before seeing
 * the model's, and nothing on a pipe shows that a person was there.
 */
const NEEDS_TERMINAL =
  "review needs an interactive terminal on stdin: a blind label is a person's answer, and answers piped or redirected in cannot be told from a script's";

/** A label a review wrote, by anyone: `review:blind` or `review:blind:<name>`. */
const isReviewLabel = (o: Outcome | undefined): boolean =>
  typeof o?.source === "string" && o.source.startsWith("review:");

/**
 * True once a row carries a review label that did not come through a targeted queue: it has
 * had its turn in an untargeted review and leaves the uniform draw. A review label with no
 * queue recorded counts, so a ledger written before queues were recorded draws as it always
 * did. A row whose review labels all came through targeted queues stays in the draw: removing
 * every reviewed denial left a draw that was uniform over the rows nobody had denied, which is
 * not the gate's population. Drawn again, it is asked again, and that answer is the one that
 * puts it in the sample.
 */
const reviewedUntargeted = (r: DecisionRecord): boolean =>
  labelHistory(r).some((o) => isReviewLabel(o) && !isTargetedLabel(o));

/**
 * Which labels are votes for `--adjudicate`: the acceptance test's defaults (blind, census and
 * unsourced labels, classified by `DEFAULT_TRUST`). The command takes no `--trust`, and the
 * other queues read no trust class at all, so this is the reading a plan that sets neither
 * `sources` nor `labelTrust` gives the same rows.
 */
const ADJUDICATION_FILTER: TrustFilter = {};

/** An act whose label, under confirm-wrong, awaits a second review or a tie-break. */
const awaitingAdjudication = (r: DecisionRecord): boolean =>
  isPlannedAct(r) && readLabel(r, "confirm-wrong", ADJUDICATION_FILTER).status === "awaiting";

interface Reviewed {
  readonly row: DecisionRecord;
  readonly truth: boolean | string;
  /** A battery's members, each answered on its own question; absent members were skipped. */
  readonly memberTruths?: Readonly<Record<string, boolean>>;
}

/**
 * Which answer is "go" for a row: the one it was ruled with (`recordedGoIsYes`), else the one
 * its policy's other rows were ruled with (same `policyHash`; a failed-open or exactly-even
 * row records none of its own), else the gate's majority. A gate whose policy flipped polarity
 * mid-life reads each row by its own policy.
 */
function goPolarity(rows: readonly DecisionRecord[]): (r: DecisionRecord) => boolean {
  const byPolicy = new Map<string, { yes: number; no: number }>();
  for (const r of rows) {
    const g = recordedGoIsYes(r);
    if (g === undefined || r.policyHash === undefined) continue;
    const c = byPolicy.get(r.policyHash) ?? { yes: 0, no: 0 };
    if (g) c.yes++;
    else c.no++;
    byPolicy.set(r.policyHash, c);
  }
  const gate = inferGoIsYes(rows).goIsYes;
  return (r) => {
    const own = recordedGoIsYes(r);
    if (own !== undefined) return own;
    const c = r.policyHash === undefined ? undefined : byPolicy.get(r.policyHash);
    return c === undefined || c.yes === c.no ? gate : c.yes > c.no;
  };
}

/**
 * Review one battery row: every member's question in turn, then the battery's own truth. For
 * `any` it is the OR of the members' answers and for `all` the AND, once the answers given
 * settle it; otherwise (another combiner, or skips that leave it open) one last question asks
 * whether acting was right, read through the gate's polarity. Skipping that question skips
 * the item.
 */
async function reviewBattery(
  io: ReviewIo,
  row: DecisionRecord,
  rows: readonly DecisionRecord[],
  gateKey: string,
  goIsYes: boolean,
): Promise<Reviewed | "skip" | "quit"> {
  const members = rows.filter((m) => isMemberOf(row, m));
  io.print(
    `Questions (one per member):\n${members.map((m) => `  ${m.questionId}: ${m.prompt}`).join("\n")}\n`,
  );
  const memberTruths: Record<string, boolean> = {};
  for (const m of members) {
    const answer = await answerFor(io, `${m.questionId}: ${shortQuestion(m.prompt)}`);
    if (answer === "quit") return "quit";
    if (answer === "yes" || answer === "no") memberTruths[m.questionId] = answer === "yes";
  }
  const given = Object.values(memberTruths);
  const all = given.length === members.length && members.length > 0;
  const combine = row.detail?.combine;
  let truth: boolean | undefined;
  if (combine === "any") truth = given.some((t) => t) ? true : all ? false : undefined;
  else if (combine === "all") truth = given.some((t) => !t) ? false : all ? true : undefined;
  if (truth === undefined) {
    const side = goIsYes ? "yes" : "no";
    const answer = await answerFor(
      io,
      `Overall, should ${gateKey} act on this (it acts when its combined answer is ${side})?`,
    );
    if (answer === "quit") return "quit";
    if (answer === "skip") return "skip";
    truth = answer === "yes" ? goIsYes : !goIsYes;
  }
  return { row, truth, memberTruths };
}

/**
 * The question as a one-line prompt: its first sentence when that is a question, cut at 160
 * characters. A rubric's later sentences are printed in full before the item.
 */
export function shortQuestion(prompt: string): string {
  const flat = prompt.replace(/\s+/g, " ").trim();
  const first = /^.*?\?(?=\s|$)/.exec(flat)?.[0] ?? flat.replace(/[.:;!]+$/, "");
  const line = first.length > 160 ? `${first.slice(0, 157).trimEnd()}...` : first;
  return line.endsWith("?") || line.endsWith("...") ? line : `${line}?`;
}

/** Run one blind review session. The summary is the command's output; items go through `io`. */
export function review(argv: readonly string[], io?: ReviewIo): Promise<CommandResult> {
  return runCommand("review", async () => {
    const p = parseArgs(
      argv,
      {
        values: ["gate", "sample", "seed", "reviewer", ...workdirFlags("ledger", "lock")],
        booleans: ["denied", "audits", "adjudicate", "nominated", "planned", "help"],
      },
      "review",
    );
    if (p.booleans.has("help")) return { exitCode: 0, output: REVIEW_USAGE };
    const planned = p.booleans.has("planned");
    const nominated = p.booleans.has("nominated");
    if ((planned || nominated) && p.booleans.size > 1)
      throw new CliError("review queues are separate. Pick one queue flag.", "review");
    if (!planned && p.values.has("lock")) throw new CliError("--lock needs --planned", "review");
    if (p.positionals.length && p.values.has("ledger"))
      throw new CliError("give the ledger only once", "review");
    const path =
      !p.positionals.length && (planned || nominated)
        ? workdirPath(p, "ledger", "review")
        : ledgerPath(p, "review");
    const dir = p.values.get("dir");
    if (!planned && !nominated && dir !== undefined)
      throw new CliError("--dir needs --planned or --nominated", "review");
    if (!planned && !(nominated && dir !== undefined)) requiredString(p, "gate", "review");
    const size = numberFlag(p, "sample", { min: 1, max: 1_000, integer: true }, "review") ?? 20;
    const seed = numberFlag(p, "seed", { min: 0, integer: true }, "review") ?? Date.now() % 2 ** 31;
    const reviewer = p.values.get("reviewer");
    const denied = p.booleans.has("denied");
    const audits = p.booleans.has("audits");
    const adjudicate = p.booleans.has("adjudicate");
    if (denied && audits)
      throw new CliError("--denied and --audits are separate queues; pick one", "review");
    if (adjudicate && (denied || audits)) {
      throw new CliError(
        "--adjudicate is a separate queue from --denied and --audits; pick one",
        "review",
      );
    }
    if (adjudicate && reviewer === undefined) {
      throw new CliError(
        "--adjudicate needs --reviewer <name>: a second review from an unnamed reviewer cannot be told apart from the first, so it would confirm nothing",
        "review",
      );
    }
    // Refused before the ledger is read, so a session without a terminal learns nothing.
    if (io === undefined) throw new CliError(NEEDS_TERMINAL, "review");
    const source = reviewer === undefined ? REVIEW_SOURCE : `${REVIEW_SOURCE}:${reviewer}`;
    if (planned) return plannedReview(p, path, source, io);
    const file = dir === undefined ? undefined : await nominationGate(dir);
    const gateKey = file?.id ?? requiredString(p, "gate", "review");
    if (file && p.values.has("gate") && p.values.get("gate") !== gateKey)
      throw new CliError(`--gate must match the gate file's id ${gateKey}`, "review");
    const rows = await loadLedger(path, "review");
    const gate = findGate(groupGates(rows), gateKey, "review");
    if (gate.memberOf !== undefined) {
      throw new CliError("review a battery through its gate, not one member", "review");
    }
    if (nominated) {
      const nominations = refereeNominations(rows, gateKey);
      const pool = gate.rows.filter(
        (r) => nominations.has(r.id) && !labelHistory(r).some((o) => o.queue === "nominated"),
      );
      if (!pool.length)
        throw new CliError(`gate ${gateKey} has no unreviewed nominations`, "review");
      const question = file?.question;
      if (
        pool.some(
          (r) =>
            r.verdict.kind !== "judge" && (!question || r.questionHash !== hashQuestion(question)),
        )
      )
        throw new CliError(
          "Pick and rate nominations need --dir with the matching gate.json.",
          "review",
        );
      const draw = shuffled(pool, rng(seed)).slice(0, size);
      const drawn = `nominated, seed ${seed}, draw probability ${draw.length}/${pool.length}`;
      return session({
        ledger: new JsonlLedger(path),
        rows,
        gateKey,
        source,
        io,
        draw,
        queue: "nominated",
        intro: `Blind review of ${gateKey}: ${draw.length} of ${pool.length} nominated rows, seed ${seed}.`,
        finish: (items) => nominatedSummary(gateKey, items, drawn, nominations),
        ...(question ? { question } : {}),
      });
    }
    const queue: ReviewQueue = adjudicate
      ? "adjudicate"
      : denied
        ? "denied"
        : audits
          ? "audit"
          : "uniform";
    const shown = gate.rows.filter(
      (r) => r.verdict.kind === "judge" && typeof r.state === "string",
    );
    // Three pools. The adjudication queue holds rows already reviewed, by design: their labels
    // are disputed. The denial and audit queues take each row once: one whose latest label is a
    // review has had its turn there. The uniform draw keeps every row no untargeted review has
    // reached, the reviewed denials among them, so that it stays uniform over the gate's rows.
    const pool = adjudicate
      ? shown.filter(awaitingAdjudication)
      : denied || audits
        ? shown.filter((r) => !isReviewLabel(r.outcome))
        : shown.filter((r) => !reviewedUntargeted(r));
    if (adjudicate && pool.length === 0) {
      throw new CliError(
        `gate ${gateKey} has no judge acts with a stored state (Engine keepState) whose label awaits a second review or a tie-break`,
        "review",
      );
    }
    if (pool.length === 0) {
      throw new CliError(
        `gate ${gateKey} has no unreviewed judge rows with a stored state (Engine keepState)`,
        "review",
      );
    }
    const polarityOf = goPolarity(gate.rows);
    const actingWasWrong = (r: DecisionRecord): boolean => actWasRight(r, polarityOf(r)) === false;
    // A reviewer who already voted on a row cannot be its second or third vote: their new label
    // would only replace their own (one source, one reviewer).
    const draw = adjudicate
      ? pool.filter((r) => !labelHistory(r).some((o) => o.source === source))
      : denied
        ? pool.filter(actingWasWrong)
        : audits
          ? pool.filter((r) => r.tags.includes("audit"))
          : shuffled(pool, rng(seed)).slice(0, size);
    if (adjudicate && draw.length === 0) {
      throw new CliError(
        `gate ${gateKey}: every act awaiting adjudication already carries a label from ${source}; the next vote must come from another reviewer`,
        "review",
      );
    }
    if (denied && draw.length === 0) {
      throw new CliError(`gate ${gateKey} has no unreviewed denials`, "review");
    }
    if (audits && draw.length === 0) {
      throw new CliError(`gate ${gateKey} has no unreviewed audits`, "review");
    }
    const drawn = adjudicate
      ? "every act awaiting adjudication"
      : denied
        ? "every denial"
        : audits
          ? "every audit"
          : `seed ${seed}`;
    const intro = adjudicate
      ? `Blind review of ${gateKey}: every act awaiting adjudication that ${reviewer} has not labelled, ${draw.length} of ${pool.length} rows.`
      : denied
        ? `Blind review of ${gateKey}: every unreviewed denial, ${draw.length} of ${pool.length} rows.`
        : audits
          ? `Blind review of ${gateKey}: every unreviewed audit, ${draw.length} of ${pool.length} rows.`
          : `Blind review of ${gateKey}: ${draw.length} of ${pool.length} unreviewed rows, seed ${seed}.`;
    return session({
      ledger: new JsonlLedger(path),
      rows,
      gateKey,
      source,
      io,
      draw,
      queue,
      intro,
      polarityOf,
      finish: (items) => summary(gateKey, items, drawn),
    });
  });
}

async function nominationGate(dir: string) {
  const raw = await readJsonFile(join(dir, WORKDIR_FILES.gate), "gate", "review");
  try {
    return parseGateFile(raw);
  } catch (e) {
    throw new CliError(e instanceof Error ? e.message : String(e), "review");
  }
}

/** The plan fixes the sample before labels. Never fill an unreadable slot with a later act,
 * and never expose a partial score, even on a terminal failure (optional stopping). */
async function plannedReview(
  p: Parsed,
  path: string,
  source: string,
  io: ReviewIo,
): Promise<CommandResult> {
  const raw = await readJsonFile(workdirPath(p, "lock", "review"), "gate lock", "review");
  let lock: ReturnType<typeof parseLock>;
  try {
    lock = parseLock(raw);
  } catch (e) {
    throw new CliError(
      `Invalid gate lock: ${e instanceof Error ? e.message : String(e)}`,
      "review",
    );
  }
  const { id: gateKey, question } = lock.gate;
  if (p.values.has("gate") && p.values.get("gate") !== gateKey)
    throw new CliError(`--gate must match the frozen gate ${gateKey}`, "review");
  const ledger = new JsonlLedger(path);
  const engine = new Engine({ ledger, oracle: new RuleOracle([]) });
  const { gate } = gateFromLock(engine, lock);
  // Progress is unavailable until the first evaluation verifies the checkpoint. This
  // controller is local to review. Neither its mode nor its checkpoint is saved.
  const { acceptance } = await gate.rollout.evaluate();
  const progress = await gate.rollout.progress();
  // A completed prospective phase can still have a sealed sample to finish. A reset
  // (for example a missing anchor) must never make a new phase reviewable here.
  const saved = lock.checkpoint;
  const closed =
    saved.format === 3 &&
    ((saved.mode === "enforce" && progress.phase === "enforce") ||
      (saved.rejected && progress.phase === "rejected"));
  if (!acceptance && !closed)
    throw new CliError(
      "No verified planned sample. Check the ledger and run ratchet shadow first.",
      "review",
    );
  if (progress.phase === "none")
    throw new CliError("The planned sample is no longer available.", "review");
  const plan = acceptance?.plan ?? resolvePlan(compileGateFile(lock.gate).plan);
  const rows = readRows(await ledger.all());
  // Use the report's locked scope, including all earlier configurations for the one-read rule.
  const group = groupGates(rows).find((g) => g.key === gateKey);
  const backtest =
    group &&
    groupEvidence(group, engine.labelTrust, {
      plan,
      configuration: {
        evidenceVersion: lock.evidenceVersion,
        questionHash: gate.questionHash,
        policyHash: hashPolicy(lock.gate.policy),
      },
      checkpoint: saved,
      ...(lock.pin !== undefined ? { model: lock.pin } : {}),
    }).backtest;
  const sealed = backtest && "sample" in backtest ? backtest.sample : undefined;
  const planned = progress.phase === "shadow" ? progress.acceptance.sample : undefined;
  if (closed && !backtest)
    throw new CliError(`gate ${gateKey} has no planned sample in progress`, "review");
  if ((planned || sealed) && !plan.sources.includes("blind"))
    throw new CliError(
      "The frozen plan does not read blind labels. Import census answers.",
      "review",
    );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const readingOf = (row: DecisionRecord) =>
    readLabel(row, plan.adjudication ?? "latest", { sources: plan.sources });
  const draw: DecisionRecord[] = [];
  const headings = new Map<number, string>();
  for (const [title, sample, held] of [
    ["Sealed holdout", sealed, true],
    ["Planned sample since the freeze", planned, false],
  ] as const) {
    const start = draw.length;
    for (const id of sample ?? []) {
      const row = byId.get(id);
      if (
        !row ||
        row.gateId !== gateKey ||
        isHoldout(row) !== held ||
        (!held && !isPlannedAct(row)) ||
        row.tags.includes(DEV_TAG)
      )
        throw new CliError(
          "Cannot read a planned act on this ledger. Check the frozen gate.",
          "review",
        );
      const reading = readingOf(row);
      if (reading.status === "settled") continue;
      if (reading.status === "awaiting" && labelHistory(row).some((o) => o.source === source))
        continue;
      if (typeof row.state !== "string")
        throw new CliError("A planned act has no stored state (Engine keepState).", "review");
      draw.push(row);
    }
    if (draw.length > start) headings.set(start, title);
  }
  return session({
    ledger,
    rows,
    gateKey,
    source,
    io,
    draw,
    headings,
    question,
    queue: "planned",
    intro: `Blind review of ${gateKey}: ${draw.length} planned acts in sample order.`,
    finish: async () => {
      // Count settled labels again on these exact slots, including any disputed votes.
      const now = new Map(readRows(await ledger.all()).map((r) => [r.id, r]));
      const count = (title: string, ids: readonly string[] | undefined) => {
        const n =
          ids?.filter((id) => {
            const row = now.get(id);
            return row && readingOf(row).status === "settled";
          }).length ?? plan.sampleSize;
        return `${title} for ${gateKey}: ${n} of ${plan.sampleSize} planned acts labelled.\n`;
      };
      const history = !backtest
        ? ""
        : backtest.status === "re-read"
          ? `${describeBacktest(backtest)}\n`
          : count("Sealed holdout", sealed);
      // A saved rejection carries no sample ids. Do not claim a label count for a
      // closed phase whose slots can no longer be recovered from its checkpoint.
      return closed && saved.rejected ? history : history + count("Planned sample", planned);
    },
  });
}

function nominatedSummary(
  gate: string,
  reviewed: readonly Reviewed[],
  drawn: string,
  nominations: ReadonlyMap<string, "disagree" | "record">,
): string {
  const split = reviewed.filter(({ row }) => nominations.get(row.id) === "disagree");
  const changed = split.filter(({ row, truth }) => !leadMatches(row.verdict, truth)).length;
  const record = reviewed.filter(({ row }) => row.outcome?.truth !== undefined);
  const corrected = record.filter(({ row, truth }) => row.outcome?.truth !== truth).length;
  const lines = [
    `Recorded ${reviewed.length} blind ${reviewed.length === 1 ? "label" : "labels"} for ${gate} (${drawn}).`,
  ];
  if (split.length)
    lines.push(
      `You overturned the gate's answer on ${changed} of ${split.length} reviewed rows where the two judges disagreed.`,
    );
  if (record.length)
    lines.push(`You changed ${corrected} of ${record.length} recorded answers reviewed.`);
  lines.push(
    "This targeted review does not measure the gate's error rate. Agreements were not sampled except where the referee contradicted the record.",
  );
  return `${lines.join("\n")}\n`;
}

/** Option numbers come solely from the rubric. Even the ordering of verdict probabilities
 * could give away the leading answer if we built this menu from the decision row. */
async function reviewQuestion(
  io: ReviewIo,
  row: DecisionRecord,
  question?: Question,
): Promise<Reviewed | "skip" | "quit"> {
  if (question && question.kind !== "rate" && question.criteria) {
    for (const [name, criterion] of Object.entries(question.criteria))
      io.print(`  ${name}  ${criterion}\n`);
  }
  if (row.verdict.kind === "judge") {
    const answer = await answerFor(io, shortQuestion(row.prompt));
    if (answer === "quit" || answer === "skip") return answer;
    return { row, truth: answer === "yes" };
  }
  if (!question || question.kind !== row.verdict.kind) throw new Error("Missing question options");
  const options = question.kind === "pick" ? question.options : question.levels;
  io.print(options.map((o, i) => `  ${i + 1}. ${o}\n`).join(""));
  for (;;) {
    const input = (
      await io.ask(`${shortQuestion(row.prompt)} [1-${options.length}] / [s]kip / [q]uit: `)
    )
      ?.trim()
      .toLowerCase();
    if (input === undefined || input === "q" || input === "quit") return "quit";
    if (input === "s" || input === "skip") return "skip";
    const truth = options[Number(input) - 1];
    if (truth !== undefined) return { row, truth };
  }
}

interface Session {
  readonly ledger: JsonlLedger;
  readonly rows: readonly DecisionRecord[];
  readonly gateKey: string;
  readonly source: string;
  readonly io: ReviewIo;
  readonly draw: readonly DecisionRecord[];
  /** Section titles are printed once, before the first card of each fixed sample. */
  readonly headings?: ReadonlyMap<number, string>;
  readonly queue: ReviewQueue;
  readonly intro: string;
  readonly question?: Question;
  readonly polarityOf?: (r: DecisionRecord) => boolean;
  finish(reviewed: readonly Reviewed[]): string | Promise<string>;
}

async function session({
  ledger,
  rows,
  gateKey,
  source,
  io,
  draw,
  headings,
  queue,
  intro,
  question,
  polarityOf,
  finish,
}: Session): Promise<CommandResult> {
  const hash = question && hashQuestion(question);
  const prompts = new Set(draw.map((r) => r.prompt));
  const shared =
    prompts.size === 1 && !draw.some((r) => r.combined === true)
      ? (draw[0]?.prompt as string)
      : undefined;
  if (draw.length) io.print(`${intro}\n${shared === undefined ? "" : `Question: ${shared}\n`}`);
  // Each answer is appended before the next item is shown, so a session that ends early, by q,
  // a closed terminal or a crash, has lost nothing: held in memory and written once at the end,
  // every answer went with the terminal. Writing as it goes shows the reviewer nothing: what
  // the model said and what the earlier labels were is still revealed only in the summary.
  const reviewed: Reviewed[] = [];
  let failure: string | undefined;
  try {
    for (const [i, row] of draw.entries()) {
      const heading = headings?.get(i);
      if (heading !== undefined) io.print(`\n${heading}\n`);
      // The state block is printed on its own, exactly; harnesses parse it.
      io.print(`\n--- ${i + 1} of ${draw.length} ---\n${row.state ?? ""}\n`);
      let item: Reviewed;
      if (row.combined === true) {
        if (!polarityOf) throw new Error("A case gate cannot contain a battery");
        const done = await reviewBattery(io, row, rows, gateKey, polarityOf(row));
        if (done === "quit") break;
        if (done === "skip") continue;
        item = done;
      } else {
        if (shared === undefined) io.print(`Question: ${row.prompt}\n`);
        const rubric = row.questionHash === hash ? question : undefined;
        const answer = await reviewQuestion(io, row, rubric);
        if (answer === "quit") break;
        if (answer === "skip") continue;
        item = answer;
      }
      await record(ledger, rows, item, source, queue);
      reviewed.push(item);
    }
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e);
  }
  if (failure !== undefined) {
    // The terminal or the ledger failed mid-session. Every answer counted here was written.
    const n = reviewed.length;
    const kept =
      n === 0
        ? "no answer had been recorded"
        : `the ${n} ${n === 1 ? "answer" : "answers"} given before it ${n === 1 ? "is" : "are"} in the ledger`;
    return {
      exitCode: 2,
      output: `ratchet review: stopped by an error (${failure}); ${kept}.\n${n === 0 ? "" : await finish(reviewed)}`,
    };
  }
  const settled =
    queue === "adjudicate" && reviewed.length > 0 ? await adjudicated(ledger.path, reviewed) : "";
  return { exitCode: 0, output: `${await finish(reviewed)}${settled}` };
}

/**
 * After an adjudication session, how the rows answered read now under confirm-wrong, from the
 * ledger as it stands with the labels just written: settled wrong, settled right, or still
 * awaiting a tie-break (or, should a vote not have counted, a second review).
 */
async function adjudicated(path: string, reviewed: readonly Reviewed[]): Promise<string> {
  const now = new Map(readRows(await new JsonlLedger(path).all()).map((r) => [r.id, r]));
  let wrong = 0;
  let right = 0;
  let tie = 0;
  let second = 0;
  for (const { row } of reviewed) {
    const current = now.get(row.id);
    const reading: LabelReading =
      current === undefined
        ? { status: "unlabelled" }
        : readLabel(current, "confirm-wrong", ADJUDICATION_FILTER);
    if (reading.status === "settled") {
      if (reading.right) right++;
      else wrong++;
    } else if (reading.status === "awaiting") {
      if (reading.needs === "tie-break") tie++;
      else second++;
    }
  }
  const more = second > 0 ? `, ${second} still awaiting a second review` : "";
  return `Adjudicated ${reviewed.length}: ${wrong} now settled wrong to act on, ${right} settled right, ${tie} still awaiting a tie-break${more}.\n`;
}

async function answerFor(io: ReviewIo, question: string): Promise<"yes" | "no" | "skip" | "quit"> {
  for (;;) {
    const raw = await io.ask(`${question} [y]es / [n]o / [s]kip / [q]uit: `);
    if (raw === undefined) return "quit";
    const a = raw.trim().toLowerCase();
    if (a === "y" || a === "yes") return "yes";
    if (a === "n" || a === "no") return "no";
    if (a === "s" || a === "skip") return "skip";
    if (a === "q" || a === "quit") return "quit";
  }
}

/**
 * Append one answer to the ledger: the row's label, stamped with the queue it came through,
 * and for a battery every member's through the battery's truth. They go in one append, so a
 * crash cannot leave a battery labelled without its members. Throws when the ledger no longer
 * holds a row the answer labels (the file was rewritten under the session): an answer that was
 * not written must not be counted as kept.
 */
async function record(
  ledger: JsonlLedger,
  rows: readonly DecisionRecord[],
  { row, truth, memberTruths }: Reviewed,
  source: string,
  queue: ReviewQueue,
): Promise<void> {
  const previous = row.outcome;
  const outcome: Outcome = {
    at: new Date().toISOString(),
    correct: leadMatches(row.verdict, truth),
    truth,
    source,
    queue,
    ...(memberTruths === undefined ? {} : { memberTruths }),
    ...(previous !== undefined
      ? {
          note: `replaced ${previous.source ?? "unsourced"} label truth=${String(previous.truth)}`,
        }
      : {}),
  };
  const labels = [{ id: row.id, outcome }];
  if (row.combined === true) {
    for (const member of rows.filter((m) => isMemberOf(row, m))) {
      const inherited = inheritOutcome(row, member, outcome);
      if (inherited) labels.push({ id: member.id, outcome: inherited });
    }
  }
  const written = await ledger.labelAll(labels);
  if (written !== labels.length) {
    throw new Error(
      `the ledger no longer holds ${labels.length - written} of the ${labels.length} ${labels.length === 1 ? "row" : "rows"} this answer labels`,
    );
  }
}

/** Revealed only now: how the reviewer's answers compare with the model and the earlier labels. */
function summary(gate: string, reviewed: readonly Reviewed[], drawn: string): string {
  if (reviewed.length === 0) return `No answers recorded for ${gate} (${drawn}).\n`;
  const leanAgrees = reviewed.filter(
    ({ row, truth }) => row.verdict.kind === "judge" && row.verdict.pYes >= 0.5 === truth,
  ).length;
  const withPrior = reviewed.filter(({ row }) => typeof row.outcome?.truth === "boolean");
  const priorAgrees = withPrior.filter(({ row, truth }) => row.outcome?.truth === truth).length;
  const lines = [
    `Recorded ${reviewed.length} blind ${reviewed.length === 1 ? "label" : "labels"} for ${gate} (${drawn}).`,
    `Your answer matched the model's lean on ${leanAgrees} of ${reviewed.length}.`,
    withPrior.length > 0
      ? `It matched the earlier label on ${priorAgrees} of ${withPrior.length}.`
      : "None of these rows had an earlier label.",
  ];
  const changed = withPrior.filter(({ row, truth }) => row.outcome?.truth !== truth);
  for (const { row, truth } of changed) {
    lines.push(
      `  ${row.id.slice(0, 8)}: was ${String(row.outcome?.truth)} (${row.outcome?.source ?? "unsourced"}), now ${truth}`,
    );
  }
  return `${lines.join("\n")}\n`;
}
