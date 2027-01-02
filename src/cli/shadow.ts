import { randomUUID } from "node:crypto";
import { readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { byDecisionTime, type Case, foldCases, parseCases } from "../cases/case.ts";
import { compileGateFile, parseGateFile } from "../cases/gatefile.ts";
import { parseLock, serializeLock } from "../cases/lock.ts";
import {
  type CaseStage,
  DEFAULT_DAILY_BUDGET_USD,
  type PinMismatch,
  previewCases,
  replayHistory,
  type ShadowResult,
  shadowCases,
} from "../cases/run.ts";
import { validateGate } from "../cases/validate.ts";
import { JsonlLedger } from "../ledger/ledger.ts";
import { caseTag } from "../ledger/origin.ts";
import type { Oracle } from "../types.ts";
import { CliError, numberFlag, type Parsed, parseArgs } from "./args.ts";
import { type CommandResult, runCommand, usd } from "./common.ts";
import { liveOracle } from "./oracle.ts";
import {
  optionalWorkdirPath,
  readJsonFile,
  readTextFile,
  WORKDIR_FILES,
  workdirFlags,
  workdirPath,
} from "./workdir.ts";

export const SHADOW_USAGE = `Usage: ratchet shadow --dir <dir> [--live] [--budget <usd>] [--limit <n>] [--frozen] [--resume-pin] [--json]

Preview remaining gate requests and the first development state. With --live, record
decisions in shadow and attach answers after the gate rules. A matching lock opens
the sealed holdout and starts counting decisions made since the freeze.

  --dir <dir>      Use gate.json, cases.jsonl, holdout.jsonl, ledger.jsonl and gate.lock.json.
  --gate <file>    Gate file. Without --dir give --gate and --cases.
  --cases <file>   Development cases and subsequent exports.
  --holdout <file> Sealed cases. Defaults beside the cases file without --dir.
  --ledger <file>  Decision ledger. Defaults beside the gate without --dir.
  --lock <file>    Approved gate and rollout checkpoint. Defaults beside the gate.
  --live           Ask the gate's model. Default is a read-only preview.
  --budget <usd>   Spend cap per UTC day on this ledger. Default 0.50.
  --limit <n>      At most this many new gate requests, oldest first within each stage.
  --frozen         Use the lock even when the gate file has changed.
  --resume-pin     After a model change, try the next case with the original pin restored.
  --json           Print a single JSON object.

Exit codes: 0 ok, 2 usage error, invalid gate or unreadable input.
`;

export const CASE_FLAGS = workdirFlags("gate", "cases", "holdout", "ledger", "lock");

type Command = "shadow" | "freeze";

/** Both writers need distinct destinations. Resolve aliases before reading a development
 * preview or replacing a lock, including Windows case, stream and trailing dot aliases. */
export async function casePaths(p: Parsed, command: Command) {
  const cases = workdirPath(p, "cases", command);
  const gate =
    optionalWorkdirPath(p, "gate") ??
    (p.booleans.has("frozen")
      ? join(dirname(cases), WORKDIR_FILES.gate)
      : workdirPath(p, "gate", command));
  const paths = {
    gate,
    cases,
    holdout: optionalWorkdirPath(p, "holdout") ?? join(dirname(cases), WORKDIR_FILES.holdout),
    ledger: optionalWorkdirPath(p, "ledger") ?? join(dirname(gate), WORKDIR_FILES.ledger),
    lock: optionalWorkdirPath(p, "lock") ?? join(dirname(gate), WORKDIR_FILES.lock),
  };
  const used = new Set<string>();
  for (const name of Object.keys(paths) as (keyof typeof paths)[]) {
    const path = paths[name];
    const actual = await realpath(path).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return resolve(path);
      throw new CliError(`Cannot resolve ${name} file ${path}`, command);
    });
    const base = (s: string) =>
      basename(s)
        .toLowerCase()
        .replace(/:.*$/, "")
        .replace(/[. ]+$/, "");
    if (name !== "holdout" && [path, actual].some((s) => base(s) === WORKDIR_FILES.holdout))
      throw new CliError("The holdout is sealed. Use it only as --holdout.", command);
    const key =
      process.platform === "win32" ? join(dirname(actual).toLowerCase(), base(actual)) : actual;
    if (used.has(key))
      throw new CliError("Gate, cases, holdout, ledger and lock must be different files.", command);
    used.add(key);
    paths[name] = actual;
  }
  return paths;
}

export async function optionalText(path: string, command: Command): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new CliError(`Cannot read ${path}`, command);
  }
}

export async function developmentCases(path: string, command: Command): Promise<Case[]> {
  const events = parseCases(await readTextFile(path, "cases", command));
  if (events.some((e) => e.kind === "snapshot" && e.split === "holdout"))
    throw new CliError("The holdout is sealed. Keep it separate from development cases.", command);
  return foldCases(events);
}

async function sealedCases(path: string): Promise<Case[]> {
  const raw = await optionalText(path, "shadow");
  if (!raw) return [];
  try {
    const events = parseCases(raw);
    if (events.every((e) => e.kind !== "snapshot" || e.split === "holdout"))
      return foldCases(events);
  } catch {
    // A parser's diagnostic can include an id or a field value from a sealed case.
  }
  throw new CliError("Invalid sealed holdout. Check its events and split.", "shadow");
}

/** A crash during a checkpoint rewrite must leave a complete, readable lock. */
export async function replaceFile(path: string, text: string) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, text, { flag: "wx" });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

export function caseArgs(p: Parsed): string {
  return [...p.values]
    .filter(([k]) => CASE_FLAGS.includes(k))
    .map(([k, v]) => `--${k} ${/\s/.test(v) ? `"${v}"` : v}`)
    .join(" ");
}

/** Stands in for the provider when a live run has no case to send; being asked is a bug. */
const NOTHING_TO_ASK: Oracle = {
  id: "none",
  decide: () => Promise.reject(new Error("shadow planned no request and was asked for one")),
};

export const UNPINNED_REPLAY =
  "The lock has no recorded model ID. Replay cannot detect a model change.";

export function hasRemainingCases({ remaining }: PinMismatch): boolean {
  return remaining.holdout + remaining.prospective > 0;
}

export function describePinMismatch(mismatch: PinMismatch): string {
  const { expected, recorded, stage, remaining } = mismatch;
  const seen = recorded === null ? "no model ID" : JSON.stringify(recorded);
  const where = stage === "holdout" ? "sealed holdout" : "prospective sample";
  const left = hasRemainingCases(mismatch)
    ? `Cases left to ask  ${remaining.holdout} sealed, ${remaining.prospective} prospective.`
    : "No cases remain.";
  return (
    `Replay paused during the ${where}. Expected ${JSON.stringify(expected)}, received ${seen}. ` +
    `The ledger keeps that answer and its cost. The case will not be asked again. ${left}`
  );
}

function render(result: ShadowResult, frozen: boolean, dry: boolean): string[] {
  const lines: string[] = [];
  const stages: CaseStage[] = frozen ? ["holdout", "prospective"] : ["development"];
  if (frozen && result.stages.development.repaired) stages.unshift("development");
  const names = {
    development: "Development",
    holdout: "Sealed holdout",
    prospective: "Prospective",
  };
  for (const stage of stages) {
    const s = result.stages[stage];
    lines.push(
      `${names[stage]} (${s.cases} cases)  ${dry ? "would ask" : "asked"} ${s.asked}, already done ${s.already}, ${dry ? "would repair" : "repaired"} ${s.repaired}` +
        (dry ? "" : `, floored ${s.floored}, failed open ${s.failedOpen}, cost ${usd(s.cost)}`) +
        (s.invalidTruths ? `, invalid answers ${s.invalidTruths}` : "") +
        (s.excludedByPin ? `, excluded by model pin ${s.excludedByPin}` : ""),
    );
  }
  if (frozen)
    lines.push(`Left out ${result.skippedHistory} development history cases from new requests.`);
  if (!dry) {
    for (const stage of stages) {
      const l = result.stages[stage].labels;
      lines.push(
        `${names[stage]} labels  blind ${l.blind}, census ${l.census}, moment ${l.moment}, consequence ${l.consequence}`,
      );
    }
  }
  if (result.stoppedAtBudget)
    lines.push("Stopped at the daily budget. Resume on the next UTC day.");
  if (result.stoppedAtLimit) lines.push("More cases remain beyond --limit.");
  if (result.pinMismatch) {
    lines.push(
      describePinMismatch(result.pinMismatch),
      hasRemainingCases(result.pinMismatch)
        ? "Restore the pinned model before resuming. Each answer must match the same pin."
        : "Restore the pinned model and ingest new decisions made after the freeze before resuming.",
    );
  }
  if (result.rollout) {
    const { mode, reason, acceptance } = result.rollout;
    lines.push(`Rollout ${mode}  ${reason}`);
    if (acceptance) {
      const acts = acceptance.status === "collecting" ? acceptance.acts : acceptance.sample.length;
      lines.push(
        `Planned sample  ${acts} of ${acceptance.plan.sampleSize} acts, ${acceptance.status}.`,
      );
    } else if (result.checkpoint?.format === 3 && result.checkpoint.accepted) {
      lines.push(`Planned sample  ${result.checkpoint.accepted.sample.length} acts accepted.`);
    } else if (result.checkpoint?.format === 3 && result.checkpoint.rejected) {
      lines.push("Planned sample rejected. This configuration stays in shadow.");
    } else {
      lines.push("Planned sample reset. No acts carried forward.");
    }
  }
  return lines;
}

async function run(p: Parsed, injected?: Oracle): Promise<CommandResult> {
  const live = p.booleans.has("live");
  const force = p.booleans.has("frozen");
  const dailyBudgetUsd =
    numberFlag(p, "budget", { min: 0, above: true }, "shadow") ?? DEFAULT_DAILY_BUDGET_USD;
  const limit = numberFlag(
    p,
    "limit",
    { integer: true, min: 1, max: Number.MAX_SAFE_INTEGER },
    "shadow",
  );
  const paths = await casePaths(p, "shadow");
  const raw = await optionalText(paths.lock, "shadow");
  const saved = raw === undefined ? undefined : parseLock(raw);
  if (force && !saved)
    throw new CliError("--frozen needs a gate lock. Run ratchet freeze first.", "shadow");
  const gate =
    force && saved ? saved.gate : parseGateFile(await readJsonFile(paths.gate, "gate", "shadow"));
  const lock = saved && isDeepStrictEqual(saved.gate, gate) ? saved : undefined;
  const candidate = saved !== undefined && !lock;
  const compiled = compileGateFile(gate, lock?.pin === undefined ? {} : { pin: lock.pin });
  const dev = await developmentCases(paths.cases, "shadow");
  if (!lock) dev.sort(byDecisionTime);
  const {
    errors,
    warnings: findings,
    rendered,
  } = validateGate(compiled, dev, {
    render: live || lock ? 0 : 1,
  });
  const warnings = lock && lock.pin === undefined ? [...findings, UNPINNED_REPLAY] : findings;
  if (live && errors.length) throw new CliError(errors.join("\n"), "shadow");
  const cases = lock ? [...dev, ...(await sealedCases(paths.holdout))] : dev;
  const input = {
    gate,
    cases,
    ledger: new JsonlLedger(paths.ledger),
    resumePin: p.booleans.has("resume-pin"),
    ...(lock ? { lock } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
  // A live run that has nothing left to ask still evaluates the rollout and saves it (a planned
  // sample completed by blind review is recorded this way), so it must not need a key: the
  // provider's oracle is built only when a case will actually be sent.
  const pending = live ? await previewCases(input) : undefined;
  const willAsk = pending !== undefined && Object.values(pending.stages).some((s) => s.asked > 0);
  const result: ShadowResult = live
    ? await shadowCases({
        ...input,
        oracle: injected ?? (willAsk ? liveOracle(gate.model, "shadow") : NOTHING_TO_ASK),
        dailyBudgetUsd,
      })
    : { ...(await previewCases(input)), stoppedAtBudget: false };
  if (live && lock && result.checkpoint) {
    if ((await optionalText(paths.lock, "shadow")) !== raw)
      throw new CliError(
        "The lock changed during replay. Decisions are on the ledger. The newer lock was left in place.",
        "shadow",
      );
    await replaceFile(paths.lock, serializeLock({ ...lock, checkpoint: result.checkpoint }));
  }
  let preview = rendered[0]?.text;
  if (!live && lock) {
    // A later export lives in the same file. Never present a prospective case as a
    // development example, even when the only history in the file is undated.
    const { history } = replayHistory(lock, dev, []);
    const first = dev
      .sort(byDecisionTime)
      .find((c) => c.task === gate.task && history.has(caseTag(c.task, c.id)));
    if (first) preview = validateGate(compiled, [first], { render: 1 }).rendered[0]?.text;
  }
  const again =
    !live ||
    result.stoppedAtBudget ||
    result.stoppedAtLimit ||
    Object.values(result.stages).some((s) => s.failedOpen > 0);
  const args = caseArgs(p);
  const selected = force ? " --frozen" : "";
  const limits =
    (p.values.has("budget") ? ` --budget ${dailyBudgetUsd}` : "") +
    (limit === undefined ? "" : ` --limit ${limit}`);
  let next = lock ? `ratchet status ${args}` : `ratchet freeze ${args}`;
  if (errors.length && !force) {
    next = `ratchet validate --gate "${paths.gate}" --cases "${paths.cases}"`;
  } else if (result.pinMismatch) {
    const resume = !live && input.resumePin ? " --live" : "";
    if (hasRemainingCases(result.pinMismatch))
      next = `ratchet shadow ${args}${resume}${selected} --resume-pin${limits}`;
  } else if (again) {
    next = `ratchet shadow ${args} --live${selected}${limits}`;
  }
  if (p.booleans.has("json")) {
    return {
      exitCode: 0,
      output: `${JSON.stringify({
        dryRun: !live,
        frozen: !!lock,
        candidate,
        dailyBudgetUsd,
        errors,
        warnings,
        ...result,
        ...(preview !== undefined ? { preview, question: gate.question } : {}),
        ...(!live ? { sent: false, written: false } : {}),
        next,
      })}\n`,
    };
  }
  const lines = [
    ...(candidate
      ? ["The gate file differs from the lock. Running a new candidate in development."]
      : []),
    ...errors.map((e) => `Error  ${e}`),
    ...warnings.map((w) => `Warning  ${w}`),
    ...render(result, !!lock, !live),
  ];
  if (!live) {
    if (preview !== undefined)
      lines.push("First development state", preview, JSON.stringify(gate.question));
    lines.push("Dry run. Nothing was sent or written.");
  }
  lines.push(`Next  ${next}`);
  return { exitCode: 0, output: `${lines.join("\n")}\n` };
}

export async function shadow(
  argv: readonly string[],
  io: { readonly oracle?: Oracle } = {},
): Promise<CommandResult> {
  const result = await runCommand("shadow", async () => {
    const p = parseArgs(
      argv,
      {
        values: [...CASE_FLAGS, "budget", "limit"],
        booleans: ["live", "frozen", "resume-pin", "json", "help"],
      },
      "shadow",
    );
    if (p.booleans.has("help")) return { exitCode: 0, output: SHADOW_USAGE };
    if (p.positionals.length)
      throw new CliError(`unexpected argument "${p.positionals[0]}"`, "shadow");
    try {
      return await run(p, io.oracle);
    } catch (e) {
      throw new CliError(e instanceof Error ? e.message : String(e), "shadow");
    }
  });
  return result.exitCode === 2 && argv.includes("--json")
    ? { exitCode: 2, output: `${JSON.stringify({ error: result.output.trim() })}\n` }
    : result;
}
