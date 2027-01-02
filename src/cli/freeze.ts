import { isDeepStrictEqual } from "node:util";
import { resolvePlan } from "../acceptance.ts";
import { PASS_CHANCE_GOAL, proposeBar } from "../cases/bar.ts";
import { answerClass, type Case, type CaseSelection } from "../cases/case.ts";
import { type CompiledGate, compileGateFile, parseGateFile } from "../cases/gatefile.ts";
import { type GateApproval, LOCK_SCHEMA, serializeLock } from "../cases/lock.ts";
import { replayRows, skewedHistory } from "../cases/run.ts";
import { type GateValidation, validateGate } from "../cases/validate.ts";
import { Engine } from "../engine.ts";
import { fitActBar } from "../ledger/bars.ts";
import { isUnselected } from "../ledger/calibration.ts";
import { REPORT_DEFAULTS } from "../ledger/evidence.ts";
import { actRows } from "../ledger/exact-bar.ts";
import { JsonlLedger, settledWithoutAnswer } from "../ledger/ledger.ts";
import {
  caseTag,
  caseTagOf,
  GROUP_TAG_PREFIX,
  isHistory,
  isHoldout,
  isSelectedCase,
} from "../ledger/origin.ts";
import { trustOf } from "../ledger/sources.ts";
import { binomialTail } from "../math.ts";
import { RuleOracle } from "../oracles/rules.ts";
import { CliError, numberFlag, type Parsed, parseArgs } from "./args.ts";
import { type CommandResult, pct, runCommand, table } from "./common.ts";
import type { ReviewIo } from "./review.ts";
import {
  CASE_FLAGS,
  caseArgs,
  casePaths,
  developmentCases,
  optionalText,
  replaceFile,
} from "./shadow.ts";
import { readTextFile } from "./workdir.ts";

export const FREEZE_USAGE = `Usage: ratchet freeze --dir <dir> [--act-above <p>] [--approved-by <name>]

Review the gate, the evidence behind its bar and the planned sample. Type the gate
id at an interactive terminal to approve. The gate and lock are written only then.
Freeze compares preset bars whose exact lower bound by group meets the promise.
It proposes the lowest with at least an ${pct(PASS_CHANCE_GOAL, 0)} estimated chance of passing the
planned test, or the best chance available. If none meets the promise it tries
the Wilson scan.

  --dir <dir>          Use gate.json, cases.jsonl, holdout.jsonl, ledger.jsonl and gate.lock.json.
  --gate <file>        Candidate gate. Without --dir give --gate and --cases.
  --cases <file>       Development cases.
  --holdout <file>     Sealed cases, counted only. Defaults beside the cases file.
  --ledger <file>      Ledger of development decisions. Defaults beside the gate.
  --lock <file>        Where to save the approved gate. Defaults beside the gate.
  --act-above <p>      Set the act bar by hand instead of fitting it to the promise.
  --approved-by <name> Record who approved. The gate id must still be typed.

Exit codes: 0 frozen, 1 cancelled, 2 usage error, invalid gate or insufficient evidence.
`;

/** Count snapshots only. The approval screen never sees a held input, id, answer or
 * diagnostic containing one. There is no separate split manifest. */
async function sealedCount(path: string, task: string): Promise<number> {
  const raw = await optionalText(path, "freeze");
  if (!raw) return 0;
  let n = 0;
  try {
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      if (event.kind === "snapshot" && event.task === task) n++;
    }
  } catch {
    throw new CliError("Cannot count the sealed holdout. Check its JSON Lines format.", "freeze");
  }
  return n;
}

function provenance(cases: readonly Case[], fitTags: ReadonlySet<string>) {
  const groups = new Map<string, CaseSelection & { cases: number; fitRows: number }>();
  const answers = { blind: 0, census: 0, moment: 0, consequence: 0 };
  let withoutGroup = 0;
  for (const { snapshot, answers: labels } of cases) {
    const selection = snapshot.selection;
    const key = JSON.stringify([selection.kind, selection.population]);
    const group = groups.get(key) ?? { ...selection, cases: 0, fitRows: 0 };
    group.cases++;
    if (fitTags.has(caseTag(snapshot.task, snapshot.id))) group.fitRows++;
    groups.set(key, group);
    if (snapshot.group === undefined) withoutGroup++;
    for (const a of labels) answers[answerClass(a)]++;
  }
  return {
    selections: [...groups.values()],
    answers,
    groupsDeclared: withoutGroup < cases.length,
    withoutGroup,
  };
}

/** Restrict selection and trust before either fit, including the scan's fallback to all
 * rows. A group counts once at each preset bar even when many of its rows would act. */
async function propose(
  compiled: CompiledGate,
  ledger: JsonlLedger,
  dev: readonly Case[],
  override?: number,
) {
  const tags = new Set(dev.map((c) => caseTag(c.task, c.id)));
  const rows = replayRows(compiled, await ledger.all()).filter(
    (r) =>
      isHistory(r) && !isHoldout(r) && !settledWithoutAnswer(r) && tags.has(caseTagOf(r) ?? ""),
  );
  const models = new Set(rows.map((r) => r.model));
  if (models.size > 1)
    throw new CliError(
      "Development rows record more than one model. Freeze requires a single recorded model.",
      "freeze",
    );
  const pin = rows[0]?.model;
  const { file } = compiled;
  const plan = resolvePlan(compiled.plan);
  const { target, sources } = plan;
  const eligible = rows.filter(
    (r) => r.outcome && !isSelectedCase(r) && isUnselected(r, { sources }),
  );
  const { minSupport } = REPORT_DEFAULTS;
  const fit = override === undefined ? fitActBar(eligible, { target, minSupport, sources }) : {};
  const exact =
    override === undefined
      ? proposeBar(
          actRows(eligible, {
            sources,
            unselectedOnly: true,
            group: plan.group ?? { tagPrefix: GROUP_TAG_PREFIX },
          }),
          plan,
          file.policy.refuseBelow,
        )
      : undefined;
  const actAbove = override ?? exact?.proposed?.edge ?? fit.fitted?.threshold;
  if (actAbove === undefined) {
    const n = fit.fitRows ?? 0;
    const why =
      n < minSupport
        ? `Too few rows to fit a bar at ${pct(target)}. Found ${n} eligible labels. No exact bar passed and the Wilson scan needs at least ${minSupport} rows above the bar.`
        : fit.pointFitted
          ? `With ${n} eligible labels, the observed average reaches ${pct(target)} but neither the exact nor the Wilson lower bound does.`
          : `No bar reaches the ${pct(target)} promise on these ${n} development rows.`;
    throw new CliError(
      `${why} Collect more development evidence or set --act-above by hand.`,
      "freeze",
    );
  }
  const bySource = { blind: 0, census: 0 };
  const fitTags = new Set<string>();
  if (override === undefined) {
    for (const r of eligible) {
      const tag = caseTagOf(r);
      if (!tag || fitTags.has(tag))
        throw new CliError(
          "A development case has multiple decisions for this configuration. Check the ledger before fitting.",
          "freeze",
        );
      fitTags.add(tag);
      const cls = trustOf(r.outcome?.source);
      if (cls === "blind" || cls === "census") bySource[cls]++;
    }
    if (fitTags.size !== fit.fitRows || (exact && exact.rows !== fitTags.size))
      throw new CliError(
        "Some development rows could not be scored. Check the ledger before fitting.",
        "freeze",
      );
  }
  const bar: GateApproval["bar"] = {
    method: override !== undefined ? "manual" : exact?.proposed ? "exact" : "fitted",
    rows: fitTags.size,
    sources: bySource,
  };
  const approved = compileGateFile(
    { ...file, policy: { ...file.policy, actAbove } },
    pin === undefined ? {} : { pin },
  );
  return { approved, bar, pin, fitTags, plan, exact, scan: fit.fitted };
}

type Proposal = Awaited<ReturnType<typeof propose>>;

/** A rounded estimate of 100% would promise a pass even on a finite run of clean groups. */
function chance(p: number): string {
  if (p > 0.999) return ">99.9%";
  if (p < 0.001) return "<0.1%";
  if (p < PASS_CHANCE_GOAL && pct(p) === pct(PASS_CHANCE_GOAL)) return `<${pct(PASS_CHANCE_GOAL)}`;
  return pct(p);
}

function describeBars({ approved, bar, plan, exact, scan }: Proposal): string[] {
  if (bar.method === "manual")
    return [`Act above ${approved.file.policy.actAbove}, set by hand (--act-above).`];
  const lines = [
    `Bars fitted on ${bar.rows} eligible development rows (blind ${bar.sources.blind}, census ${bar.sources.census}).`,
  ];
  const coverage = (n: number) => `acts on ${n}/${bar.rows} rows (${pct(n / bar.rows)})`;
  if (exact?.proposed) {
    const { proposed } = exact;
    const accepted = exact.edges.filter((e) => e.accepted);
    const lowest = accepted[0] ?? proposed;
    const fewer = lowest.rows - proposed.rows;
    const goal = pct(PASS_CHANCE_GOAL, 0);
    lines.push(
      `Preset bars meeting the ${pct(plan.target)} promise by the exact one-sided ${pct(plan.confidence)} lower bound on groups.`,
      "Pass estimates assume independent acts and may be optimistic because the same rows were used to choose the bar.",
      table(
        ["Bar", "Acts (rows)", "Wrong groups", "Lower bound", "Est. pass"],
        accepted.map((e) => [
          `${e.edge.toFixed(2)}${e === proposed ? " (proposed)" : ""}`,
          `${e.rows}/${bar.rows} (${pct(e.coverage)})`,
          `${e.wrong}/${e.units}`,
          pct(e.lowerBound),
          chance(e.passChance),
        ]),
      ),
      proposed === lowest
        ? `The lowest bar meeting the promise keeps the most coverage (${pct(proposed.coverage)}) with an estimated ${chance(proposed.passChance)} chance of passing the planned test.`
        : `Moving from ${lowest.edge.toFixed(2)} to ${proposed.edge.toFixed(2)} reduces coverage from ${pct(lowest.coverage)} to ${pct(proposed.coverage)} (${fewer} fewer row${fewer === 1 ? "" : "s"}) and raises the estimated chance of passing the planned test from ${chance(lowest.passChance)} to ${chance(proposed.passChance)}.`,
      exact.reachesGoal
        ? `This is the lowest bar with at least an ${goal} estimated chance of passing.`
        : `Even the best estimated chance of passing falls short of ${goal}.`,
    );
  }
  if (scan) {
    const chosen = bar.method === "fitted" ? " (proposed)" : "";
    lines.push(`Wilson scan${chosen}  ${scan.threshold}  ${coverage(scan.n)}.`);
  }
  if (bar.method === "fitted") {
    const { sampleSize, maxErrors, target } = plan;
    const allowed =
      maxErrors === 0
        ? "no wrong acts"
        : `up to ${maxErrors} wrong act${maxErrors === 1 ? "" : "s"}`;
    const pass = binomialTail(sampleSize, sampleSize - maxErrors, target);
    lines.push(
      "No exact bar. The Wilson scan meets the promise on average on these rows.",
      `The planned test allows ${allowed} in ${sampleSize}. At exactly ${pct(target)} accuracy, a gate passes ${pass < 0.001 ? "less than 0.1%" : pct(pass)} of the time with independent acts.`,
      "For more margin, set a stricter bar with --act-above or collect more development rows.",
    );
  }
  return lines;
}

function describe(proposal: Proposal, v: GateValidation, approval: GateApproval): string {
  const {
    approved: { file },
    plan,
    pin,
  } = proposal;
  const q = file.question;
  const { answers } = approval;
  const lines = [
    `Freeze gate ${file.id} for ${file.task}`,
    `Question ${q.id} (${q.kind})  ${q.prompt}`,
    ...(q.kind === "pick" ? [`Options  ${JSON.stringify(q.options)}`] : []),
    ...(q.kind === "rate"
      ? [`Levels  ${JSON.stringify(q.levels)}`]
      : Object.entries(q.criteria ?? {}).map(([key, criterion]) => `  ${key}  ${criterion}`)),
    `State  ${file.state.title ?? "(no title)"}`,
    ...file.state.entries.map(
      ({ name, from, as, ...settings }) =>
        `  ${name} from ${from} as ${as}${Object.keys(settings).length ? `  ${JSON.stringify(settings)}` : ""}`,
    ),
    `Floors  ${v.floors.length}. Reversible ${file.reversible ? "yes" : "no"}.`,
  ];
  for (const [i, f] of v.floors.entries()) {
    const rule = file.floors[i];
    const when = rule
      ? `${rule.on} ${JSON.stringify(rule.when)}. ${rule.why}`
      : "Every case is a one-way door.";
    lines.push(
      `  ${f.id} -> ${f.action}  ${when}`,
      `    Fired on ${f.fired} of ${v.cases}, ${f.answered} answered ${JSON.stringify(f.answers)}`,
    );
  }
  lines.push(
    ...v.warnings.map((w) => `Warning  ${w}`),
    ...approval.selections.map(
      (s) =>
        `Selection  ${s.kind}, ${s.cases} cases, ${s.fitRows} used for fitting. Population  ${s.population ?? "undeclared"}`,
    ),
    `Development answers  blind ${answers.blind}, census ${answers.census}, moment ${answers.moment}, consequence ${answers.consequence}.`,
    approval.groupsDeclared
      ? `Groups declared. ${approval.withoutGroup} cases without a group are treated as independent.`
      : "No group declared. The cases are being treated as independent.",
    ...describeBars(proposal),
    `Policy  ${JSON.stringify(file.policy)}`,
    `Promise ${pct(plan.target)}. Planned sample needs ${plan.sampleSize} acts at ${pct(plan.confidence)} confidence, ${plan.maxErrors} errors allowed, at most ${plan.group?.maxPerGroup} per group.`,
    `Read ${plan.sources.join(", ")} labels under ${plan.adjudication ?? "latest"}.`,
    `Sealed holdout  ${approval.holdout} cases.`,
    `Model requested  ${file.model ?? "unspecified"}. Recorded pin  ${pin ?? "none, rollout will be unpinned"}.`,
    `Approver  ${approval.approvedBy ?? "unnamed"}.`,
  );
  return `${lines.join("\n")}\n`;
}

async function run(p: Parsed, io: ReviewIo): Promise<CommandResult> {
  const override = numberFlag(p, "act-above", { min: 0, max: 1 }, "freeze");
  const approvedBy = p.values.get("approved-by")?.trim();
  if (approvedBy !== undefined && (!approvedBy || /[\r\n]/.test(approvedBy)))
    throw new CliError("--approved-by needs a name on one line", "freeze");
  const paths = await casePaths(p, "freeze");
  const original = await readTextFile(paths.gate, "gate", "freeze");
  const compiled = compileGateFile(parseGateFile(JSON.parse(original)));
  const development = async () =>
    (await developmentCases(paths.cases, "freeze")).filter((c) => c.task === compiled.file.task);
  const dev = await development();
  const validation = validateGate(compiled, dev);
  if (validation.errors.length) throw new CliError(validation.errors.join("\n"), "freeze");
  const ledger = new JsonlLedger(paths.ledger);
  const proposal = await propose(compiled, ledger, dev, override);
  const { approved, bar, pin, fitTags } = proposal;
  const { file } = approved;
  const approval: GateApproval = {
    ...provenance(dev, fitTags),
    bar,
    holdout: await sealedCount(paths.holdout, file.task),
    ...(approvedBy !== undefined ? { approvedBy } : {}),
  };
  const previous = await optionalText(paths.lock, "freeze");
  io.print(describe(proposal, validation, approval));
  if (previous !== undefined)
    io.print("Approval replaces the existing lock and starts a new evidence phase.\n");
  if ((await io.ask(`Type the gate id "${file.id}" to confirm: `)) !== file.id) {
    return { exitCode: 1, output: "Freeze cancelled. Nothing written.\n" };
  }
  const frozenAt = new Date().toISOString();
  if (
    (await optionalText(paths.gate, "freeze")) !== original ||
    (await optionalText(paths.lock, "freeze")) !== previous ||
    !isDeepStrictEqual(await development(), dev)
  )
    throw new CliError(
      "Gate, lock or cases changed during approval. Review the new files before freezing.",
      "freeze",
    );

  // A new controller consumes the ledger through its current end, even when the fit used
  // no rows. Only Rollout can mint the empty-ledger witness for the next process.
  const gate = new Engine({ ledger, oracle: new RuleOracle([]) }).gate(approved.spec);
  const status = await gate.rollout.evaluate();
  const checkpoint = gate.rollout.checkpoint();
  if (!checkpoint) throw new CliError(status.reason, "freeze");
  const lock = serializeLock({
    schema: LOCK_SCHEMA,
    gate: file,
    evidenceVersion: approved.evidenceVersion,
    frozenAt,
    skewedHistory: skewedHistory(dev, frozenAt),
    ...(pin !== undefined ? { pin } : {}),
    approval,
    checkpoint,
  });
  const updated = `${JSON.stringify(file, null, 2)}\n`;
  await replaceFile(paths.gate, updated);
  try {
    await replaceFile(paths.lock, lock);
  } catch (e) {
    // A failed second write must not leave an unapproved change to the candidate
    // on disk. Do not roll back over an intervening edit by another writer.
    if ((await optionalText(paths.gate, "freeze")) === updated)
      await replaceFile(paths.gate, original);
    throw e;
  }
  return {
    exitCode: 0,
    output: `Froze ${file.id} at ${frozenAt} with act bar ${file.policy.actAbove}.\nNext  ratchet shadow ${caseArgs(p)} --live\n`,
  };
}

export function freeze(argv: readonly string[], io?: ReviewIo): Promise<CommandResult> {
  return runCommand("freeze", async () => {
    const p = parseArgs(
      argv,
      {
        values: [...CASE_FLAGS, "act-above", "approved-by"],
        booleans: ["help"],
      },
      "freeze",
    );
    if (p.booleans.has("help")) return { exitCode: 0, output: FREEZE_USAGE };
    if (p.positionals.length)
      throw new CliError(`unexpected argument "${p.positionals[0]}"`, "freeze");
    if (!io) throw new CliError("Freeze needs an interactive terminal.", "freeze");
    try {
      return await run(p, io);
    } catch (e) {
      throw new CliError(e instanceof Error ? e.message : String(e), "freeze");
    }
  });
}
