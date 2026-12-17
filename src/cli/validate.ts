import { realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { CaseError, foldCases, parseCases } from "../cases/case.ts";
import { compileGateFile, GateFileError, parseGateFile } from "../cases/gatefile.ts";
import { type GateValidation, validateGate } from "../cases/validate.ts";
import { CliError, numberFlag, parseArgs } from "./args.ts";
import { type CommandResult, runCommand, table } from "./common.ts";
import { readJsonFile, readTextFile, WORKDIR_FILES, workdirFlags, workdirPath } from "./workdir.ts";

export const VALIDATE_USAGE = `Usage: ratchet validate (--dir <dir> | --gate <file> --cases <file>) [--render 3] [--json]

Check a draft against development cases without calling an oracle. Show projection
errors, possible answer leakage, floor counts and the answers where each floor fires.

  --dir <dir>      Read gate.json and cases.jsonl here. The holdout stays sealed.
  --gate <file>    Gate file to check.
  --cases <file>   Development cases in JSON Lines format.
  --render <n>     Include the first n successfully projected states verbatim.
  --json           Print the findings as one JSON object.

Exit codes: 0 no errors, 1 validation errors, 2 usage error or unreadable file.
`;

function render(v: GateValidation): string {
  const lines = [
    ...v.errors.map((e) => `Error: ${e}`),
    ...v.warnings.map((w) => `Warning: ${w}`),
    table(
      ["Floor", "Action", "Fired", "Answered", "Answers"],
      v.floors.map((f) => [
        f.id,
        f.action,
        String(f.fired),
        String(f.answered),
        Object.entries(f.answers)
          .map(([answer, n]) => `${answer} ${n}`)
          .join(", ") || "-",
      ]),
    ),
    "",
    `${v.projected} of ${v.cases} development cases projected. Floors leave ${v.oracleCases} for the oracle.`,
    `${v.withoutGroup} without a group. A case without a group counts as a group of its own, which claims it is independent of every other case.`,
    `Unused inputs: ${v.unusedInputs.join(", ") || "none"}.`,
  ];
  for (const { id, text } of v.rendered) lines.push("", `Case ${id}`, text);
  return `${lines.join("\n")}\n`;
}

/** An explicit path or a symlink must not turn either input into a peek at the holdout. */
async function developmentPath(path: string): Promise<string> {
  function check(name: string): void {
    // Windows also accepts a stream suffix and trailing dots or spaces on a file name.
    const base = basename(name)
      .toLowerCase()
      .replace(/:.*$/, "")
      .replace(/[. ]+$/, "");
    if (base === WORKDIR_FILES.holdout) {
      throw new CliError("the holdout is sealed. Use development cases only", "validate");
    }
  }
  check(resolve(path));
  let actual: string;
  try {
    actual = await realpath(path);
  } catch {
    throw new CliError(`file not found or unreadable: ${path}`, "validate");
  }
  check(actual);
  return actual;
}

export function validate(argv: readonly string[]): Promise<CommandResult> {
  return runCommand("validate", async () => {
    const p = parseArgs(
      argv,
      {
        values: [...workdirFlags("gate", "cases"), "render"],
        booleans: ["json", "help"],
      },
      "validate",
    );
    if (p.booleans.has("help")) return { exitCode: 0, output: VALIDATE_USAGE };
    if (p.positionals.length)
      throw new CliError(`unexpected argument "${p.positionals[0]}"`, "validate");
    if (p.values.has("dir") && (p.values.has("gate") || p.values.has("cases"))) {
      throw new CliError("use either --dir or both --gate and --cases", "validate");
    }
    const n = numberFlag(p, "render", { integer: true, min: 0 }, "validate") ?? 0;
    const gatePath = workdirPath(p, "gate", "validate");
    const casesPath = workdirPath(p, "cases", "validate");
    const json = p.booleans.has("json");
    try {
      const gate = parseGateFile(
        await readJsonFile(await developmentPath(gatePath), "gate", "validate"),
      );
      const text = await readTextFile(await developmentPath(casesPath), "cases", "validate");
      const v = validateGate(compileGateFile(gate), foldCases(parseCases(text)), { render: n });
      return {
        exitCode: v.errors.length ? 1 : 0,
        output: json ? `${JSON.stringify(v, null, 2)}\n` : render(v),
      };
    } catch (e) {
      if (!(e instanceof GateFileError || e instanceof CaseError)) throw e;
      const errors = e instanceof GateFileError ? e.problems : [e.message];
      return {
        exitCode: 1,
        output: json
          ? `${JSON.stringify({ errors, warnings: [] }, null, 2)}\n`
          : errors.map((s) => `Error: ${s}\n`).join(""),
      };
    }
  });
}
