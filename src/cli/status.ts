/**
 * `ratchet status`: where one decision stands, and the next thing to do about it.
 *
 * The path from an export to a gate that may act has seven steps, three files a person edits and
 * two moments only a person can supply. Someone in the middle of it should not have to work out
 * which step they are on from which files exist. This command reads the directory and nothing
 * else (no oracle is asked, nothing is written) and answers three questions in order: what is
 * here, what does the evidence say, and what comes next, marking the steps that are a person's
 * so that an agent driving the path knows where to stop and ask.
 *
 * It reads a frozen gate through its lock, so the plan it reports progress against is the gate's
 * own (its cap per group, its label sources, its pinned model) and the grade it prints is the one
 * `Rollout` would reach, never a weaker ledger-only reading.
 */

import { readFile, realpath, stat } from "node:fs/promises";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolvePlan } from "../acceptance.ts";
import { proposeBar } from "../cases/bar.ts";
import {
  type AnswerClass,
  answerClass,
  type Case,
  caseKey,
  foldCases,
  labelOrder,
  parseCases,
} from "../cases/case.ts";
import type { GateFile, MapFile } from "../cases/files.ts";
import { type CompiledGate, compileGateFile, parseGateFile } from "../cases/gatefile.ts";
import { type GateLock, gateFromLock, parseLock, UnsupportedLockError } from "../cases/lock.ts";
import { parseMapFile } from "../cases/map.ts";
import {
  type PinMismatch,
  previewCases,
  ReplayedHistoryError,
  replayHistory,
  replayRows,
} from "../cases/run.ts";
import { placeholders, validateGate } from "../cases/validate.ts";
import { Engine } from "../engine.ts";
import { describeActBar, describeExactBar } from "../ledger/bars.ts";
import { type Backtest, describeBacktest, describeGrade } from "../ledger/evidence.ts";
import { actRows, fitExactBar } from "../ledger/exact-bar.ts";
import {
  type DecisionRecord,
  hashQuestion,
  JsonlLedger,
  type Ledger,
  MemoryLedger,
  settledWithoutAnswer,
} from "../ledger/ledger.ts";
import { caseTag, caseTagOf, GROUP_TAG_PREFIX, isHistory, isHoldout } from "../ledger/origin.ts";
import { DEFAULT_TRUST } from "../ledger/sources.ts";
import { hashPolicy } from "../policy.ts";
import { isProbability } from "../questions.ts";
import type { RolloutStatus } from "../rollout.ts";
import type { Oracle } from "../types.ts";
import { CliError, type Parsed, parseArgs } from "./args.ts";
import {
  type CommandResult,
  describeHealth,
  groupEvidence,
  groupGates,
  readLedgerRows,
  runCommand,
} from "./common.ts";
import {
  describePinMismatch,
  developmentCases,
  hasRemainingCases,
  UNPINNED_REPLAY,
} from "./shadow.ts";
import { optionalWorkdirPath, WORKDIR_FILES, type WorkdirFile, workdirFlags } from "./workdir.ts";

export const STATUS_USAGE = `Usage: ratchet status --dir <dir> [--json]

Where one decision stands, and what to do next. Reads the files in the directory, asks no
oracle and writes nothing.

  --dir <dir>   The decision's directory: map.json, gate.json, cases.jsonl, holdout.jsonl,
                ledger.jsonl and gate.lock.json, whichever exist. Each also has a flag of its
                own (--map, --gate, --cases, --holdout, --ledger, --lock).
  --json        Print one JSON object: the stage, what was found, the evidence, what is
                waiting on a person, and the next steps with who may take each.

A step marked "yours" is a person's: a declaration about how the work was done, an approval,
a blind label, or agreeing to send data to a provider. Everything else can be run by anyone.

Exit codes: 0 report (including file problems), 2 usage error.
`;

const FILES: readonly WorkdirFile[] = ["map", "gate", "cases", "holdout", "ledger", "lock"];

/**
 * How far along the path a decision is.
 * - `start`: no gate file yet.
 * - `draft`: a gate file or a map that does not yet pass its checks.
 * - `ingest`: the files are ready and no cases have been ingested.
 * - `develop`: cases are in; development history is being replayed and the gate improved.
 * - `freeze`: development rows support a bar; a person can approve the gate.
 * - `frozen`: approved, with cases still to replay or replay paused at the model check.
 * - `qualifying`: the planned sample is filling from decisions made after the freeze.
 * - `labels`: the planned sample is complete and waiting for labels.
 * - `qualified`: the planned test passed; the gate may be enforced by the application.
 * - `rejected`: the planned test failed; this configuration stays in shadow.
 */
export type Stage =
  | "start"
  | "draft"
  | "ingest"
  | "develop"
  | "freeze"
  | "frozen"
  | "qualifying"
  | "labels"
  | "qualified"
  | "rejected";

export interface NextStep {
  /** `person`: only a person may take this step. `anyone`: a person or an agent. */
  readonly actor: "person" | "anyone";
  readonly command?: string;
  readonly why: string;
}

export interface StatusReport {
  readonly dir?: string;
  readonly gate?: string;
  readonly stage: Stage;
  readonly files: Readonly<Record<WorkdirFile, boolean>>;
  /** Problems that stop a file from being read as what it should be. */
  readonly problems: readonly string[];
  readonly cases?: {
    readonly development: number;
    readonly sealed: number;
    readonly afterFreeze: number;
    readonly answers: Readonly<Record<AnswerClass, number>>;
    /** Cases whose answer a fit can read: an admitted class, from a census or a random draw. */
    readonly readable: number;
    readonly unanswered: number;
  };
  readonly frozen?: {
    readonly at: string;
    readonly by?: string;
    readonly actAbove: number;
    readonly bar: "exact" | "fitted" | "manual";
    readonly pin?: string;
    /** True when gate.json has since been edited: a new candidate, not the frozen gate. */
    readonly candidate: boolean;
  };
  readonly pinMismatch?: PinMismatch;
  /** Cases the next replay would ask, by stage. */
  readonly toAsk?: {
    readonly development: number;
    readonly holdout: number;
    readonly prospective: number;
  };
  readonly evidence: readonly string[];
  readonly planned?: {
    readonly acts: number;
    readonly needed: number;
    readonly status: "collecting" | "awaiting-labels" | "accepted" | "rejected";
    readonly unlabelled?: number;
    /** Of the unlabelled, acts whose "wrong" awaits a second reviewer or a tie-break. */
    readonly disputed?: number;
    /** Planned acts a day since the freeze, when there is enough to say. */
    readonly perDay?: number;
    readonly daysLeft?: number;
  };
  /** Things only a person can settle, each in a sentence. */
  readonly waiting: readonly string[];
  readonly next: readonly NextStep[];
}

export interface StatusIo {
  readonly now?: () => Date;
}

/** `status` asks nothing; an oracle that is ever called here is a bug, and says so. */
const NO_ORACLE: Oracle = {
  id: "status",
  decide: () => Promise.reject(new Error("ratchet status asks no oracle")),
};

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const quoted = (path: string): string => (/\s/.test(path) ? `"${path}"` : path);

/** What the map says about its own answers that a person still has to settle. */
function mapWaiting(map: MapFile): { blocking: string[]; open: string[] } {
  const blocking: string[] = [];
  const open: string[] = [];
  const a = map.answer;
  if (a?.unsorted !== undefined && a.unsorted.length > 0) {
    blocking.push(
      `map.json answer.unsorted lists ${a.unsorted.map((v) => JSON.stringify(v)).join(", ")}: say for each whether it is an answer (answer.values) or not an answer to this decision (answer.skip). Ingest refuses the map until then.`,
    );
  }
  if (a?.by !== undefined && a.by.person.length === 0) {
    blocking.push(
      `map.json answer.by.person is empty: list the values of "${a.by.from}" that are people. Ingest refuses the map until then.`,
    );
  }
  if (map.selection.kind === "unknown") {
    open.push(
      'map.json selection.kind is "unknown": say whether the file holds every decision of a population, a random draw from it, or cases chosen for a reason. Until then no bar is fitted on these cases and no grade reads them. It is part of each case, so settle it before the first ingest.',
    );
  }
  if (a !== undefined && a.exposed === "unknown") {
    open.push(
      "map.json answer.exposed is \"unknown\": say whether people had seen a model's or a rule's suggestion before answering. Until then every answer is counted and none is fitted on. Settle it before the first ingest.",
    );
  }
  return { blocking, open };
}

interface Loaded {
  readonly unsupportedLock: boolean;
  readonly files: Record<WorkdirFile, boolean>;
  readonly problems: string[];
  readonly map?: MapFile;
  readonly gate?: GateFile;
  readonly compiled?: CompiledGate;
  readonly dev?: Case[];
  readonly sealed: readonly Case[];
  readonly ledger: Ledger;
  readonly rows: readonly DecisionRecord[];
  readonly lock?: GateLock;
}

async function load(p: Parsed): Promise<Loaded> {
  const paths = Object.fromEntries(FILES.map((f) => [f, optionalWorkdirPath(p, f)])) as Record<
    WorkdirFile,
    string | undefined
  >;
  if (FILES.every((f) => paths[f] === undefined)) {
    throw new CliError("--dir <dir> is required", "status");
  }
  const problems: string[] = [];
  let unsupportedLock = false;
  const files = {} as Record<WorkdirFile, boolean>;
  const actual = new Map<WorkdirFile, string>();
  for (const file of FILES) {
    const path = paths[file];
    files[file] = false;
    if (path === undefined) continue;
    try {
      if ((await stat(path)).isFile()) {
        actual.set(file, await realpath(path));
        files[file] = true;
      } else problems.push(`${file}: not a file: ${path}`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") problems.push(`${file}: ${message(e)}`);
    }
  }
  // A second flag must not route a sealed file through a parser that quotes its input.
  for (const [file, path] of actual) {
    const name = basename(path)
      .toLowerCase()
      .replace(/:.*$/, "")
      .replace(/[. ]+$/, "");
    if (file !== "holdout" && (path === actual.get("holdout") || name === WORKDIR_FILES.holdout)) {
      files[file] = false;
      problems.push(`${file}: the holdout is sealed. Use it only as --holdout.`);
    }
  }
  const read = async <T>(file: WorkdirFile, parse: (text: string) => T): Promise<T | undefined> => {
    const path = paths[file];
    if (path === undefined || !files[file]) return undefined;
    try {
      return parse(await readFile(path, "utf8"));
    } catch (e) {
      if (e instanceof UnsupportedLockError) unsupportedLock = true;
      // A sealed case must never surface through a parser's message.
      problems.push(
        file === "holdout"
          ? "holdout.jsonl does not read as sealed cases"
          : `${file}: ${message(e)}`,
      );
      return undefined;
    }
  };
  const map = await read("map", (t) => parseMapFile(JSON.parse(t)));
  const gate = await read("gate", (t) => parseGateFile(JSON.parse(t)));
  const lock = await read("lock", (t) => parseLock(t));
  let dev: Case[] | undefined;
  if (paths.cases !== undefined && files.cases) {
    try {
      dev = await developmentCases(paths.cases, "shadow");
    } catch (e) {
      problems.push(`cases: ${message(e)}`);
    }
  }
  // Fold inside the redaction boundary too: conflicts and orphan answers name cases.
  const sealed =
    (await read("holdout", (t) => {
      const events = parseCases(t);
      const known = new Set(dev?.map((c) => caseKey(c.task, c.id)));
      for (const e of events) {
        if (e.kind === "snapshot" && (e.split !== "holdout" || known.has(caseKey(e.task, e.id))))
          throw new Error("Invalid sealed split");
      }
      return foldCases(events).filter((c) => c.task === gate?.task);
    })) ?? [];
  // A skipped line could be the very act or label that settles the plan. Report damage
  // in the same object as other file problems, before suggesting any replay or approval.
  const ledger =
    !files.ledger || paths.ledger === undefined
      ? new MemoryLedger()
      : new JsonlLedger(paths.ledger);
  let rows: DecisionRecord[] = [];
  if (files.ledger) {
    try {
      const parsed = readLedgerRows(await ledger.all());
      const note = describeHealth(ledger.health, parsed.malformed);
      if (note !== undefined) problems.push(`ledger: ${note}`);
      rows = parsed.rows;
      if (
        rows.some(
          (r) =>
            !isProbability(r.go) ||
            !isProbability(r.confidence) ||
            r.tags.some((t) => typeof t !== "string"),
        )
      )
        problems.push("ledger: a decision has invalid probabilities or non-string tags");
    } catch (e) {
      problems.push(`ledger: ${message(e)}`);
    }
  }
  let compiled: CompiledGate | undefined;
  if (gate !== undefined) {
    const frozen = lock !== undefined && isDeepStrictEqual(lock.gate, gate);
    compiled = compileGateFile(gate, frozen && lock.pin !== undefined ? { pin: lock.pin } : {});
  }
  return {
    ledger,
    rows,
    files,
    problems,
    unsupportedLock,
    ...(map !== undefined ? { map } : {}),
    ...(gate !== undefined ? { gate } : {}),
    ...(compiled !== undefined ? { compiled } : {}),
    ...(dev !== undefined ? { dev } : {}),
    sealed,
    ...(lock !== undefined ? { lock } : {}),
  };
}

function countCases(
  dev: readonly Case[],
  compiled: CompiledGate | undefined,
  history: ReadonlySet<string> | undefined,
  sealed: number,
): NonNullable<StatusReport["cases"]> {
  const answers: Record<AnswerClass, number> = { blind: 0, census: 0, moment: 0, consequence: 0 };
  const admitted: readonly string[] = compiled?.sources ?? ["blind", "census"];
  let readable = 0;
  let unanswered = 0;
  let afterFreeze = 0;
  let development = 0;
  for (const c of dev) {
    if (compiled !== undefined && c.task !== compiled.file.task) continue;
    if (history && !history.has(caseTag(c.task, c.id))) afterFreeze++;
    else development++;
    const best = labelOrder(c.answers).at(-1);
    if (best === undefined) {
      unanswered++;
      continue;
    }
    const cls = answerClass(best);
    answers[cls]++;
    const kind = c.snapshot.selection.kind;
    if (admitted.includes(cls) && (kind === "census" || kind === "random")) readable++;
  }
  return { development, sealed, afterFreeze, answers, readable, unanswered };
}

const DAY = 86_400_000;

/** A plan edit can preserve every decision hash. Scope the candidate to the development
 * history used by freeze so an earlier lock's samples cannot qualify it. */
function developmentRows(
  compiled: CompiledGate,
  dev: readonly Case[],
  rows: readonly DecisionRecord[],
) {
  const tags = new Set(dev.map((c) => caseTag(c.task, c.id)));
  return replayRows(compiled, rows).filter(
    (r) =>
      isHistory(r) && !isHoldout(r) && !settledWithoutAnswer(r) && tags.has(caseTagOf(r) ?? ""),
  );
}

/** Build the report. Pure of output; `status` renders it. */
export async function readStatus(p: Parsed, io: StatusIo = {}): Promise<StatusReport> {
  const loaded = await load(p);
  const { files, problems, map, gate, compiled, dev, lock, ledger, rows, sealed } = loaded;
  const dir = p.values.get("dir");
  const at = dir === undefined ? "<dir>" : quoted(dir);
  const waiting: string[] = [];
  const next: NextStep[] = [];
  const evidence: string[] = [];
  const base = { ...(dir !== undefined ? { dir } : {}), files, problems, evidence, waiting, next };

  const fromMap = map === undefined ? { blocking: [], open: [] } : mapWaiting(map);
  waiting.push(...fromMap.blocking, ...fromMap.open);
  const held = gate === undefined ? [] : placeholders(gate);
  for (const field of held)
    waiting.push(`gate.json ${field} still has a placeholder for a person to replace.`);

  if (problems.length > 0) {
    const schema = files.gate && !gate ? "gate" : files.map && !map ? "map" : undefined;
    next.push(
      schema
        ? {
            actor: "anyone",
            command: `ratchet schema ${schema}`,
            why: "check file access and compare the file with its schema to resolve the problems above",
          }
        : {
            actor: "anyone",
            command: `ratchet status --dir ${at}`,
            why: loaded.unsupportedLock
              ? "use a Ratchet reader that supports this lock, then check progress again. Keep the holdout sealed"
              : "restore the unreadable files listed above from their originals, then check progress again. Keep the holdout sealed",
          },
    );
    return { ...base, ...(gate ? { gate: gate.id } : {}), stage: "draft" };
  }

  if (!files.gate && !files.map) {
    next.push({
      actor: "anyone",
      command: `ratchet init <export> --dir ${at}`,
      why: "profile an export of decisions already made and scaffold map.json and gate.json",
    });
    return { ...base, stage: "start" };
  }

  if (gate === undefined || compiled === undefined) {
    next.push({
      actor: "anyone",
      command: "ratchet schema gate",
      why: "draft the missing gate.json using the gate schema",
    });
    return { ...base, stage: "draft" };
  }

  const frozen = lock !== undefined && isDeepStrictEqual(lock.gate, gate);
  const frozenInfo =
    lock === undefined
      ? {}
      : {
          frozen: {
            at: lock.frozenAt,
            ...(lock.approval.approvedBy !== undefined ? { by: lock.approval.approvedBy } : {}),
            actAbove: lock.gate.policy.actAbove,
            bar: lock.approval.bar.method,
            ...(lock.pin !== undefined ? { pin: lock.pin } : {}),
            candidate: !frozen,
          },
        };
  const head = { ...base, gate: gate.id, ...frozenInfo };

  if (lock !== undefined && !frozen) {
    waiting.push(
      "gate.json differs from the frozen gate, so this is a new candidate in development. The frozen gate is unchanged. `ratchet shadow --frozen` continues it. A candidate needs its own freeze and fresh cases for its test.",
    );
  }

  if (fromMap.blocking.length > 0) {
    next.push({
      actor: "person",
      why: "settle what map.json leaves to a person (listed above) before ingesting cases",
    });
    return { ...head, stage: "draft" };
  }
  if (held.length > 0) {
    next.push({ actor: "person", why: "replace the placeholders in gate.json listed above" });
  }

  if (dev === undefined) {
    if (fromMap.open.length > 0) {
      next.push({
        actor: "person",
        why: "make the declarations in map.json first: they are part of every case, so a change after ingest needs a fresh directory",
      });
    }
    next.push({
      actor: "anyone",
      command: `ratchet ingest <export> --dir ${at} --preview`,
      why: "see the cases the map produces, then run it again without --preview",
    });
    return { ...head, stage: files.map ? "ingest" : "draft" };
  }

  const history = frozen ? replayHistory(lock, dev, rows).history : undefined;
  const cases = countCases(dev, compiled, history, sealed.length);
  const withCases = { ...head, cases };
  const findings = validateGate(compiled, dev);
  if (findings.errors.length > 0) {
    problems.push(...findings.errors.map((e) => `gate: ${e}`));
    next.push({
      actor: "anyone",
      command: `ratchet validate --dir ${at} --render 3`,
      why: "check gate.json against the development cases again after the errors are fixed",
    });
    return { ...withCases, stage: "draft" };
  }

  let preview: Awaited<ReturnType<typeof previewCases>>;
  try {
    preview = await previewCases({
      ...(frozen ? { lock } : { gate }),
      cases: frozen ? [...dev, ...sealed] : dev,
      ledger,
    });
  } catch (error) {
    if (!(error instanceof ReplayedHistoryError)) throw error;
    problems.push(error.message);
    next.push({
      actor: "person",
      command: `ratchet freeze --dir ${at}`,
      why: "start a fresh evidence phase after checking the development history",
    });
    return { ...withCases, stage: "frozen" };
  }
  const toAsk = {
    development: preview.stages.development.asked,
    holdout: preview.stages.holdout.asked,
    prospective: preview.stages.prospective.asked,
  };
  const repairs = Object.values(preview.stages).reduce((n, stage) => n + stage.repaired, 0);
  const attachAnswers: NextStep = {
    actor: "anyone",
    command: `ratchet shadow --dir ${at} --live`,
    why: `${repairs} existing decision${repairs === 1 ? " has" : "s have"} imported answers to attach. This asks nothing new. Check status again after replay.`,
  };

  const group = groupGates(rows).find((g) => g.key === gate.id);
  const plan = resolvePlan(compiled.plan);
  let backtest: Backtest | undefined;
  if (group !== undefined) {
    const scoped = frozen ? group : { ...group, rows: developmentRows(compiled, dev, group.rows) };
    if (!frozen && new Set(scoped.rows.map((r) => r.model)).size > 1) {
      problems.push(
        "Development rows record more than one model. Freeze requires a single recorded model.",
      );
      next.push({
        actor: "anyone",
        command: `ratchet report --dir ${at}`,
        why: "check the recorded models and develop a candidate with a single model pin",
      });
      return { ...withCases, toAsk, stage: "develop" };
    }
    const read = groupEvidence(scoped, DEFAULT_TRUST, {
      target: gate.promise,
      plan,
      configuration: {
        evidenceVersion: compiled.evidenceVersion,
        questionHash: hashQuestion(compiled.file.question),
        policyHash: hashPolicy(compiled.file.policy),
      },
      ...(frozen ? { checkpoint: lock.checkpoint } : {}),
      ...(frozen && lock.pin !== undefined ? { model: lock.pin } : {}),
    });
    evidence.push(describeGrade(read.grade));
    backtest = read.backtest;
    if (read.backtest !== undefined && read.grade.kind !== "backtested") {
      evidence.push(describeBacktest(read.backtest));
    }
    if (!frozen) {
      evidence.push(describeActBar(read.bar, read.levers));
      // The fixed sequence is descriptive. Freeze compares all permitted edges at
      // the plan's confidence and falls back to the Wilson scan.
      const acts = actRows(scoped.rows, {
        sources: plan.sources,
        unselectedOnly: true,
        group: plan.group ?? { tagPrefix: GROUP_TAG_PREFIX },
      });
      const exact = fitExactBar(acts, { target: plan.target, confidence: plan.confidence });
      evidence.push(
        `fixed-sequence bar, a group counted once: ${describeExactBar({ bar: exact, leftOut: 0 })}`,
      );
      if (toAsk.development > 0) {
        next.push({
          actor: "person",
          command: `ratchet shadow --dir ${at} --live`,
          why: `${toAsk.development} development cases have not been asked under this gate; a live run sends them to the gate's model provider and spends money, so agree both first (without --live it is a dry run)`,
        });
        return { ...withCases, toAsk, stage: "develop" };
      }
      if (repairs > 0) {
        next.push(attachAnswers);
        return { ...withCases, toAsk, stage: "develop" };
      }
      const proposal = proposeBar(acts, plan, gate.policy.refuseBelow);
      if (proposal.proposed !== undefined || read.bar.fitted !== undefined) {
        next.push({
          actor: "person",
          command: `ratchet freeze --dir ${at}`,
          why: "the development rows support a bar at the promise. Freeze shows the planned test's odds and asks for your approval of the question, the evidence, the floors and where the answers came from",
        });
        return { ...withCases, toAsk, stage: "freeze" };
      }
      next.push({
        actor: "anyone",
        command: `ratchet report --dir ${at}`,
        why: "no bar reaches the promise on these rows: read where the gate and the recorded answers differ, improve the question or the evidence shown, and replay; or bring more cases",
      });
      return { ...withCases, toAsk, stage: "develop" };
    }
  } else if (!frozen) {
    next.push({
      actor: "anyone",
      command: `ratchet shadow --dir ${at}`,
      why: "a dry run: see exactly what the gate's model would be shown, with nothing sent",
    });
    next.push({
      actor: "person",
      command: `ratchet shadow --dir ${at} --live`,
      why: `replay ${toAsk.development} development cases in shadow; this sends them to the gate's model provider and spends money, so agree both first`,
    });
    return { ...withCases, toAsk, stage: "develop" };
  }

  // Frozen from here on: the planned sample is `Rollout`'s to judge, restored from the lock.
  const { gate: restored } = gateFromLock(
    new Engine({ oracle: NO_ORACLE, ledger }),
    lock as GateLock,
  );
  const rollout: RolloutStatus = await restored.rollout.evaluate();
  const saved = (lock as GateLock).checkpoint;
  if (lock?.pin === undefined) evidence.push(UNPINNED_REPLAY);
  const excluded =
    (preview.stages.holdout.excludedByPin ?? 0) + (preview.stages.prospective.excludedByPin ?? 0);
  if (excluded > 0)
    evidence.push(
      `The model pin excludes ${excluded} recorded answer${excluded === 1 ? "" : "s"} from the frozen gate's evidence.`,
    );
  const savedEnforce = saved.mode === "enforce";
  const savedRejected = saved.format === 3 && saved.rejected;
  const acceptance = rollout.acceptance;
  const needed = plan.sampleSize;
  let planned: StatusReport["planned"];
  if (rollout.mode === "enforce") {
    planned = { acts: needed, needed, status: "accepted" };
  } else if (acceptance?.status === "collecting") {
    const since =
      ((io.now?.() ?? new Date()).getTime() - Date.parse((lock as GateLock).frozenAt)) / DAY;
    const perDay = acceptance.acts > 0 && since >= 1 ? acceptance.acts / since : undefined;
    planned = {
      acts: acceptance.acts,
      needed,
      status: "collecting",
      ...(perDay !== undefined
        ? { perDay, daysLeft: Math.ceil((needed - acceptance.acts) / perDay) }
        : {}),
    };
  } else if (acceptance?.status === "awaiting-labels") {
    planned = {
      acts: needed,
      needed,
      status: "awaiting-labels",
      unlabelled: acceptance.unlabelled,
      ...(acceptance.awaitingAdjudication !== undefined
        ? { disputed: acceptance.awaitingAdjudication }
        : {}),
    };
  } else if (acceptance?.status === "rejected" || savedRejected) {
    planned = { acts: needed, needed, status: "rejected" };
  } else if (acceptance?.status === "accepted") {
    planned = { acts: needed, needed, status: "accepted" };
  }
  evidence.push(`rollout: ${rollout.reason}`);
  const result = { ...withCases, toAsk, ...(planned !== undefined ? { planned } : {}) };

  if (preview.pinMismatch) {
    waiting.push(describePinMismatch(preview.pinMismatch));
    if (hasRemainingCases(preview.pinMismatch)) {
      next.push({
        actor: "person",
        command: `ratchet shadow --dir ${at} --resume-pin`,
        why: "restore the pinned model and preview the remaining cases. Adding --live sends data and spends money, with the same model check on each answer",
      });
    } else {
      next.push({
        actor: "person",
        why: "restore the pinned model and ingest new decisions made after the freeze before resuming. Every available case already has a decision",
      });
    }
    return { ...result, stage: "frozen", pinMismatch: preview.pinMismatch };
  }

  const unsaved =
    (rollout.mode === "enforce") !== savedEnforce ||
    (planned?.status === "rejected") !== savedRejected;
  const behind = "the ledger now settles the planned sample and the lock does not record it yet";
  if (toAsk.holdout > 0 || toAsk.prospective > 0) {
    const what = [
      toAsk.holdout > 0
        ? `${toAsk.holdout} sealed holdout case${toAsk.holdout === 1 ? "" : "s"} (read once, by this gate)`
        : "",
      toAsk.prospective > 0
        ? `${toAsk.prospective} decision${toAsk.prospective === 1 ? "" : "s"} made after the freeze`
        : "",
    ]
      .filter(Boolean)
      .join(" and ");
    next.push({
      actor: "person",
      command: `ratchet shadow --dir ${at} --live`,
      why:
        `replay ${what}. A live run sends data to the gate's model provider and spends money` +
        (unsaved ? `. It also saves the result because ${behind}` : ""),
    });
    return { ...result, stage: "frozen" };
  }

  if (repairs > 0) {
    next.push(attachAnswers);
    return { ...result, stage: "frozen" };
  }
  if (unsaved) {
    next.push({
      actor: "anyone",
      command: `ratchet shadow --dir ${at} --live`,
      why: `${behind}. This asks nothing new and saves the result`,
    });
  }
  // A sealed sample waiting for labels is a person's work too, and it need not wait for the
  // planned sample: its acts are fixed already.
  const sealedWaiting = backtest?.status === "awaiting-labels" ? backtest.unlabelled : 0;
  const importAnswers: NextStep = {
    actor: "anyone",
    command: `ratchet ingest <later export> --dir ${at}`,
    why: "the frozen plan accepts only census labels. Import the missing answers, then check status again",
  };
  const blind = plan.sources.includes("blind");
  if (sealedWaiting > 0 && planned?.status !== "awaiting-labels") {
    next.push(
      blind
        ? {
            actor: "person",
            command: `ratchet review --dir ${at} --planned`,
            why: `${sealedWaiting} act${sealedWaiting === 1 ? "" : "s"} of the sealed holdout's sample still need${sealedWaiting === 1 ? "s" : ""} a label the plan reads. Review the missing labels blind to complete the backtest`,
          }
        : importAnswers,
    );
  }
  if (planned?.status === "accepted") {
    next.push({
      actor: "person",
      why: "the planned test passed. Enforcing is your decision and happens in your application: load gate.lock.json with gateFromLock(engine, lock) over this ledger, call gate.rollout.evaluate(), and honour gate.ask(project(input)). Turn audits on so the gate can be demoted by evidence.",
    });
    return { ...result, stage: "qualified" };
  }
  if (planned?.status === "rejected") {
    next.push({
      actor: "anyone",
      command: `ratchet trail --dir ${at}`,
      why: "the planned test failed, so this configuration stays in shadow. Read the wrong acts and revise the gate. A person must freeze the new candidate before its test can begin",
    });
    return { ...result, stage: "rejected" };
  }
  if (planned?.status === "awaiting-labels") {
    next.push(
      blind
        ? {
            actor: "person",
            command: `ratchet review --dir ${at} --planned`,
            why:
              `the planned sample is complete and ${planned.unlabelled} of its acts have no label the plan reads; review them blind, or ingest the export that holds their answers` +
              (planned.disputed !== undefined && planned.disputed > 0
                ? `. ${planned.disputed} of them carry a "wrong" that counts only once another reviewer confirms it or breaks a tie: pass a --reviewer who has not labelled them`
                : ""),
          }
        : importAnswers,
    );
    return { ...result, stage: "labels" };
  }
  if (blind || sealedWaiting === 0)
    next.push({
      actor: "anyone",
      command: `ratchet ingest <later export> --dir ${at}`,
      why: "ingest decisions made after the freeze to fill the planned sample. A person must approve sending them to the model provider for replay",
    });
  return { ...result, stage: "qualifying" };
}

const STAGE_WORDS: Readonly<Record<Stage, string>> = {
  start: "not started",
  draft: "drafting the map and the gate",
  ingest: "ready to ingest cases",
  develop: "developing on history",
  freeze: "ready for a person to freeze",
  frozen: "frozen, with cases still to replay",
  qualifying: "qualifying on decisions made after the freeze",
  labels: "planned sample complete, waiting for labels",
  qualified: "qualified: the planned test passed",
  rejected: "rejected: the planned test failed",
};

function render(r: StatusReport): string {
  const lines: string[] = [];
  const name = r.gate ?? "(no gate yet)";
  const stage = r.pinMismatch ? "frozen, replay paused at the model check" : STAGE_WORDS[r.stage];
  lines.push(`${name}${r.dir !== undefined ? ` in ${r.dir}` : ""}: ${stage}`, "");
  const present = (Object.keys(r.files) as WorkdirFile[]).filter((f) => r.files[f]);
  lines.push(`Files     ${present.length > 0 ? present.join(", ") : "none"}`);
  if (r.cases !== undefined) {
    const c = r.cases;
    const parts = [
      `${c.development} development`,
      `${c.sealed} sealed`,
      ...(c.afterFreeze > 0 ? [`${c.afterFreeze} decided after the freeze`] : []),
    ];
    lines.push(`Cases     ${parts.join(", ")}`);
    const classes = (Object.entries(c.answers) as [AnswerClass, number][])
      .filter(([, n]) => n > 0)
      .map(([cls, n]) => `${cls} ${n}`);
    lines.push(
      `Answers   ${c.readable} a fit can read${classes.length > 0 ? ` (${classes.join(", ")})` : ""}, ${c.unanswered} unanswered`,
    );
  }
  if (r.frozen !== undefined) {
    const f = r.frozen;
    lines.push(
      `Frozen    ${f.at}${f.by !== undefined ? ` by ${f.by}` : ""}, act above ${f.actAbove} (${f.bar}), model ${f.pin ?? "unpinned"}${f.candidate ? "; gate.json has changed since" : ""}`,
    );
  }
  if (r.toAsk !== undefined) {
    const t = r.toAsk;
    const total = t.development + t.holdout + t.prospective;
    if (total > 0) {
      lines.push(
        `To replay ${[
          t.development > 0 ? `${t.development} development` : "",
          t.holdout > 0 ? `${t.holdout} sealed` : "",
          t.prospective > 0 ? `${t.prospective} after the freeze` : "",
        ]
          .filter(Boolean)
          .join(", ")}`,
      );
    }
  }
  if (r.planned !== undefined) {
    const p = r.planned;
    const pace =
      p.perDay !== undefined && p.daysLeft !== undefined
        ? `; at ${p.perDay.toFixed(1)} a day since the freeze, about ${p.daysLeft} more day${p.daysLeft === 1 ? "" : "s"}`
        : "";
    const state =
      p.status === "collecting"
        ? `${p.acts} of ${p.needed} acts collected${pace}. Nothing about their answers is read until the sample is complete.`
        : p.status === "awaiting-labels"
          ? `complete, ${p.unlabelled} of ${p.needed} acts without a label the plan reads`
          : p.status === "accepted"
            ? `${p.needed} acts, passed`
            : `${p.needed} acts, failed`;
    lines.push(`Planned   ${state}`);
  }
  if (r.problems.length > 0) {
    lines.push("", "Problems");
    for (const problem of r.problems) lines.push(`  - ${problem}`);
  }
  if (r.evidence.length > 0) {
    lines.push("", "Evidence");
    for (const e of r.evidence) lines.push(`  - ${e}`);
  }
  if (r.waiting.length > 0) {
    lines.push("", "Waiting on a person");
    for (const w of r.waiting) lines.push(`  - ${w}`);
  }
  lines.push("", "Next");
  for (const step of r.next) {
    const who = step.actor === "person" ? "yours" : "anyone";
    lines.push(
      step.command !== undefined ? `  ${step.command}` : "  (no command)",
      `      ${who}: ${step.why}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function status(argv: readonly string[], io: StatusIo = {}): Promise<CommandResult> {
  return runCommand("status", async () => {
    const p = parseArgs(
      argv,
      { values: workdirFlags(...FILES), booleans: ["json", "help"] },
      "status",
    );
    if (p.booleans.has("help")) return { exitCode: 0, output: STATUS_USAGE };
    if (p.positionals.length > 0) {
      throw new CliError(`unexpected argument "${p.positionals[0]}"`, "status");
    }
    const report = await readStatus(p, io);
    return {
      exitCode: 0,
      output: p.booleans.has("json") ? `${JSON.stringify(report)}\n` : render(report),
    };
  });
}
