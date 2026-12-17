import { realpath } from "node:fs/promises";
import { basename } from "node:path";
import { parseGateFile } from "../cases/gatefile.ts";
import { type RefereeResult, refereeCases } from "../cases/referee.ts";
import { DEFAULT_DAILY_BUDGET_USD } from "../cases/run.ts";
import { describeGrade } from "../ledger/evidence.ts";
import { JsonlLedger } from "../ledger/ledger.ts";
import type { Oracle } from "../types.ts";
import { CliError, numberFlag, parseArgs, requiredString } from "./args.ts";
import { type CommandResult, runCommand, table, usd } from "./common.ts";
import { liveOracle } from "./oracle.ts";
import { readJsonFile, WORKDIR_FILES, workdirFlags, workdirPath } from "./workdir.ts";

export const REFEREE_USAGE = `Usage: ratchet referee --dir <dir> --model <id> [--live] [--budget <usd>] [--limit <n>] [--json]

Ask a different model family the same question on each stored state. The second
gate records shadow decisions only. Review contradictions with review --nominated.

  --dir <dir>       Use gate.json and ledger.jsonl here.
  --gate <file>     Read this gate file.
  --ledger <file>   Read and append to this ledger.
  --model <id>      The referee model. It must differ in family from the gate's.
  --live            Send requests. The default is a read-only preview.
  --budget <usd>    Spend cap per UTC day across this ledger. Default 0.50.
  --limit <n>       At most this many new requests, in ledger order.
  --json            Print a single JSON object.

Exit codes: 0 ok, 2 usage error or unreadable input.
`;

const caution =
  "Rows where both judges are wrong together are invisible to disagreement. Agreement with the record cannot reveal an error shared by all three.";

function render(result: RefereeResult, gateId: string, model: string): string {
  const { dryRun, stages, asked, failedOpen, cost, pairs, differ, disagreements } = result;
  const { both, gateOnly, refereeOnly, neither } = result.table;
  const lines = [
    `${gateId}.referee (${model})  ${dryRun ? "would ask" : "asked"} ${asked}`,
    ...Object.entries(stages).map(
      ([stage, s]) =>
        `  ${stage}  ${dryRun ? "would ask" : "asked"} ${s.asked}, already answered ${s.already}`,
    ),
    dryRun
      ? "Dry run. Nothing was sent or written."
      : `Failed open ${failedOpen}. Cost ${usd(cost)}.`,
  ];
  if (result.stoppedAtBudget)
    lines.push("Stopped at the daily budget. Resume on the next UTC day.");
  if (result.stoppedAtLimit) lines.push("More rows remain beyond --limit.");
  lines.push(
    `Pairs compared  ${pairs}. Leading answers differed on ${differ}.`,
    ...disagreements.map(describeGrade),
    `Agreement with recorded answers on ${both + gateOnly + refereeOnly + neither} pairs with labels eligible for fitting`,
    table(
      ["", "Referee agreed", "Referee disagreed"],
      [
        ["Gate agreed", String(both), String(gateOnly)],
        ["Gate disagreed", String(refereeOnly), String(neither)],
      ],
    ),
    caution,
  );
  return `${lines.join("\n")}\n`;
}

/** Refuse even an explicit path or symlink to the sealed file before reading its contents. */
async function inputPath(path: string, what: string): Promise<string> {
  const actual = await realpath(path).catch(() => {
    throw new CliError(`${what} not found or unreadable: ${path}`, "referee");
  });
  if (
    [path, actual].some(
      (p) =>
        basename(p)
          .toLowerCase()
          .replace(/:.*$/, "")
          .replace(/[. ]+$/, "") === WORKDIR_FILES.holdout,
    )
  )
    throw new CliError("The holdout is sealed. Referee replayed decisions in a ledger.", "referee");
  return actual;
}

export async function referee(
  argv: readonly string[],
  io: { readonly oracle?: Oracle } = {},
): Promise<CommandResult> {
  const result = await runCommand("referee", async () => {
    const p = parseArgs(
      argv,
      {
        values: [...workdirFlags("gate", "ledger"), "model", "budget", "limit"],
        booleans: ["live", "json", "help"],
      },
      "referee",
    );
    if (p.booleans.has("help")) return { exitCode: 0, output: REFEREE_USAGE };
    if (p.positionals.length)
      throw new CliError(`unexpected argument "${p.positionals[0]}"`, "referee");
    const model = requiredString(p, "model", "referee").trim();
    const dailyBudgetUsd =
      numberFlag(p, "budget", { min: 0, above: true }, "referee") ?? DEFAULT_DAILY_BUDGET_USD;
    const limit = numberFlag(
      p,
      "limit",
      { integer: true, min: 1, max: Number.MAX_SAFE_INTEGER },
      "referee",
    );
    const gatePath = await inputPath(workdirPath(p, "gate", "referee"), "gate");
    const path = await inputPath(workdirPath(p, "ledger", "referee"), "ledger");
    if (gatePath === path)
      throw new CliError("Gate and ledger must be different files.", "referee");
    try {
      const gate = parseGateFile(await readJsonFile(gatePath, "gate", "referee"));
      const report = await refereeCases({
        gate,
        ledger: new JsonlLedger(path),
        model,
        dailyBudgetUsd,
        ...(limit !== undefined ? { limit } : {}),
        ...(p.booleans.has("live")
          ? { oracle: io.oracle ?? (() => liveOracle(model, "referee")) }
          : {}),
      });
      const output = p.booleans.has("json")
        ? `${JSON.stringify({
            gate: gate.id,
            model,
            dailyBudgetUsd,
            ...report,
            ...(report.dryRun ? { sent: false, written: false } : {}),
            sentences: report.disagreements.map(describeGrade),
            caution,
          })}\n`
        : render(report, gate.id, model);
      return { exitCode: 0, output };
    } catch (e) {
      throw new CliError(e instanceof Error ? e.message : String(e), "referee");
    }
  });
  return result.exitCode === 2 && argv.includes("--json")
    ? { exitCode: 2, output: `${JSON.stringify({ error: result.output.trim() })}\n` }
    : result;
}
