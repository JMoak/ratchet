/**
 * `ratchet guide`: print the onboarding guide a coding agent follows, the text of
 * `skills/ratchet-onboard/SKILL.md`. The file ships in the package as an Agent Skill, so a
 * harness that loads skills can be pointed at its directory (`--path`), and one that does not
 * can be told to run this command and read the output. Either way the agent reads one text.
 */

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError, parseArgs } from "./args.ts";
import { type CommandResult, runCommand } from "./common.ts";

export const GUIDE_USAGE = `Usage: ratchet guide [--path]

Print the guide a coding agent follows to onboard a decision from an export of decisions
already made: what ratchet is for, the path command by command, how to write the question
and the state, what an agent must not do and why, and the questions to put to the person.

  --path   Print the directory of the skill instead (skills/ratchet-onboard in this
           package), to copy or link into an agent harness that loads Agent Skills.

Exit codes: 0 ok, 2 usage error or a package without its skills directory.
`;

/** The skill's place in the package, from the package root. */
export const GUIDE_FILE = ["skills", "ratchet-onboard", "SKILL.md"] as const;

/**
 * The guide's path. This module sits two directories below the package root in the source tree
 * (`src/cli`) and three in a build (`dist/src/cli`), and nowhere else is searched, so a
 * same-named file further up a user's disk is never mistaken for it.
 */
async function locate(): Promise<{ readonly path: string; readonly text: string }> {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const root of [join(here, "..", ".."), join(here, "..", "..", "..")]) {
    const path = join(root, ...GUIDE_FILE);
    try {
      return { path, text: await readFile(path, "utf8") };
    } catch {
      // Try the other layout.
    }
  }
  throw new CliError(`this installation is missing ${GUIDE_FILE.join("/")}`, "guide");
}

/** Print the guide, or with `--path` the skill's directory. */
export function guide(argv: readonly string[]): Promise<CommandResult> {
  return runCommand("guide", async () => {
    const p = parseArgs(argv, { booleans: ["path", "help"] }, "guide");
    if (p.booleans.has("help")) return { exitCode: 0, output: GUIDE_USAGE };
    if (p.positionals.length > 0) {
      throw new CliError(`unexpected argument "${p.positionals[0]}"`, "guide");
    }
    const { path, text } = await locate();
    if (p.booleans.has("path")) return { exitCode: 0, output: `${dirname(path)}\n` };
    return { exitCode: 0, output: text.endsWith("\n") ? text : `${text}\n` };
  });
}
