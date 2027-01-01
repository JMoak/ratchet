import { CHECK_USAGE, check } from "./check.ts";
import type { CommandResult } from "./common.ts";
import { FREEZE_USAGE, freeze } from "./freeze.ts";
import { GUIDE_USAGE, guide } from "./guide.ts";
import { HOOK_USAGE, hook } from "./hook.ts";
import { INGEST_USAGE, ingest } from "./ingest.ts";
import { INIT_USAGE, init } from "./init.ts";
import { PROFILE_USAGE, profile } from "./profile.ts";
import { REFEREE_USAGE, referee } from "./referee.ts";
import { REPLAY_USAGE, replay } from "./replay.ts";
import { REPORT_USAGE, report } from "./report.ts";
import { REVIEW_USAGE, type ReviewIo, review } from "./review.ts";
import { SCHEMA_USAGE, schema } from "./schema.ts";
import { SHADOW_USAGE, shadow } from "./shadow.ts";
import { STATUS_USAGE, status } from "./status.ts";
import { TRAIL_USAGE, trail } from "./trail.ts";
import { VALIDATE_USAGE, validate } from "./validate.ts";

export { check, checkGate } from "./check.ts";
export type { CommandResult } from "./common.ts";
export { groupGates, loadLedger } from "./common.ts";
export { freeze } from "./freeze.ts";
export { guide } from "./guide.ts";
export { ingest } from "./ingest.ts";
export { init } from "./init.ts";
export { type OfferedProfile, profile, readProfile, renderProfile } from "./profile.ts";
export { referee } from "./referee.ts";
export { replay, replayGate } from "./replay.ts";
export { buildReport, report } from "./report.ts";
export { REVIEW_SOURCE, type ReviewIo, review } from "./review.ts";
export { schema } from "./schema.ts";
export { shadow } from "./shadow.ts";
export { type NextStep, type Stage, type StatusReport, status } from "./status.ts";
export {
  buildTrail,
  type GradedBar,
  type InferredBar,
  inferBars,
  renderTrail,
  selectTrail,
  type Trail,
  type TrailEntry,
  type TrailMember,
  trail,
} from "./trail.ts";
export { validate } from "./validate.ts";

export const HELP = `ratchet: earn automated decisions from a record, and read what the record shows.

Onboard a decision from decisions already made (one directory per decision, --dir <dir>):
  ratchet init     <export> --dir <dir> [--task <id>] [--format csv|jsonl] [--json] [--force]
  ratchet ingest   <export> --dir <dir> [--preview] [--skip-invalid] [--holdout-share 0.3] [--json]
  ratchet ingest   --source claude-code --dir <dir> [--since <iso>] [--project <text>] [--preview]
  ratchet validate --dir <dir> [--render 3] [--json]
  ratchet shadow   --dir <dir> [--live] [--budget <usd>] [--limit <n>] [--frozen] [--resume-pin] [--json]
  ratchet freeze   --dir <dir> [--act-above <p>] [--approved-by <name>]
  ratchet status   --dir <dir> [--json]
  ratchet referee  --dir <dir> --model <id> [--live] [--budget <usd>] [--limit <n>] [--json]
  ratchet schema   <case|map|gate>
  ratchet guide    [--path]

Read a ledger (a positional <ledger>, or --dir <dir> to read a frozen gate with its own plan):
  ratchet report [<ledger>] [--dir <dir>] [--lock <file>] [--gate <id>] [--target 0.98]
                 [--min-support 30] [--min-estimated 30] [--trust <prefix>=<class> ...]
                 [--profile <file> ...] [--exact-bar [--group <tagPrefix>]] [--json]
  ratchet check  [<ledger>] [--dir <dir>] [--lock <file>] [--gate <id>] [--promise <p>]
                 [--require measured|backtested|estimated] [--min-rows 30] [--min-estimated 30]
                 [--max-ece <e>] [--model <id>] [--window 500] [--trust <prefix>=<class> ...]
                 [--profile <file> ...] [--min-support 30]
  ratchet replay <ledger> --gate <id> --act-above <p> [--refuse-below <p>]
                 [--go-is-yes true|false] [--json]
  ratchet review <ledger> --gate <id> [--sample 20] [--seed <n>] [--reviewer <name>]
                 [--denied | --audits | --adjudicate | --nominated]
  ratchet review --dir <dir> (--planned | --nominated) [--reviewer <name>]
  ratchet trail  [<ledger>] [--dir <dir>] [--lock <file>] [--gate <id>] [--request <id>]
                 [--last 10] [--target 0.98] [--min-estimated 30] [--trust <prefix>=<class> ...]
                 [--profile <file> ...] [--min-support 30] [--json]
  ratchet profile build <ledger...> --model <pin> --kind <judge|pick|rate>
                 [--question-hash <h>] [--target 0.98 ...] [--min-support 30] [--resolution 100]
                 [--trust <prefix>=<class> ...] [--out <file>]
  ratchet profile show <file> [--json]
  ratchet profile merge <a> <b> [<c> ...] --out <file>
  ratchet hook   <claude-code|codex> <event|install|status|replay> [--live] [--budget <usd>]
  ratchet help [command]

Onboarding:
  init     Profile an export in code and scaffold map.json and gate.json. It guesses each
           column's role and says why; it never guesses what only a person knows.
  ingest   Turn an export (or Claude Code's transcripts) into cases, and seal the most
           recent groups as a holdout before any gate has seen them.
  validate Check a gate file against the cases, with every figure computed here.
  shadow   Replay cases through the gate in shadow. A dry run unless --live. History can
           fit a bar and never promote; decisions made after a freeze fill the planned sample.
  freeze   A person's step: approve the question, the evidence, the floors and where the
           answers came from. Needs a terminal.
  status   Where the decision stands and what to do next, with the steps that are a person's.
  referee  Ask a model of another family the same question. Its answers are a second gate's
           rows, never labels: they bound disagreement and nominate rows for review.
  schema   Print the JSON Schema of a case line, a map file or a gate file.
  guide    Print the guide a coding agent follows to onboard a decision.

Reading a ledger:
  report   Evidence grade, calibration, posture, fitted bar and coverage, models,
           failures and cost, per gate.
  check    The CI gate: fail when a gate's evidence is weaker than required, or it
           breaks its accuracy promise, its ECE bound or its model pin.
  replay   Re-rule every recorded verdict under a new policy, without oracle calls.
  review   Blind review: label rows yourself before seeing the model's answers. A uniform
           sample by default; --planned for the acts a frozen gate's samples still need.
  trail    How each decision was reached: members, verdict, floor, action and label,
           with each gate's inferred bar and its grade.
  profile  Build, show or merge a calibration profile: a model's confidence on other
           gates' labelled rows, which a new gate can borrow a shadow bar from.
  hook     Shadow a coding agent's permission prompts and learn from the answers.

<ledger> is a JSON Lines file written by JsonlLedger. Rows group by gate id, or by
question id in ledgers written before gates.

Exit codes: 0 ok; 1 a check or a validation failed, or a freeze was declined; 2 usage error
or unreadable input.
`;

const USAGE: Readonly<Record<string, string>> = {
  report: REPORT_USAGE,
  check: CHECK_USAGE,
  replay: REPLAY_USAGE,
  review: REVIEW_USAGE,
  trail: TRAIL_USAGE,
  profile: PROFILE_USAGE,
  hook: HOOK_USAGE,
  ingest: INGEST_USAGE,
  validate: VALIDATE_USAGE,
  shadow: SHADOW_USAGE,
  freeze: FREEZE_USAGE,
  referee: REFEREE_USAGE,
  init: INIT_USAGE,
  schema: SCHEMA_USAGE,
  guide: GUIDE_USAGE,
  status: STATUS_USAGE,
};

/**
 * Dispatch one command line. Never throws; every outcome is an exit code and some text. Only
 * `review` and `freeze` talk to a person, through `io`; report, check, replay, trail, status,
 * validate, schema and guide only read; `profile` writes nothing but the file its `--out` names;
 * `init`, `ingest`, `shadow` and `referee` write only inside the directory they are given, and
 * the last two ask an oracle only when told `--live`.
 */
export async function main(argv: readonly string[], io?: ReviewIo): Promise<CommandResult> {
  const [command, ...rest] = argv;
  switch (command) {
    case "report":
      return report(rest);
    case "check":
      return check(rest);
    case "replay":
      return replay(rest);
    case "review":
      return review(rest, io);
    case "trail":
      return trail(rest);
    case "profile":
      return profile(rest);
    case "hook":
      return hook(rest);
    case "ingest":
      return ingest(rest);
    case "validate":
      return validate(rest);
    case "shadow":
      return shadow(rest);
    case "freeze":
      return freeze(rest, io);
    case "referee":
      return referee(rest);
    case "init":
      return init(rest);
    case "schema":
      return schema(rest);
    case "guide":
      return guide(rest);
    case "status":
      return status(rest);
    case "help":
    case "--help":
    case "-h": {
      const topic = rest[0];
      if (topic === undefined) return { exitCode: 0, output: HELP };
      const usage = USAGE[topic];
      if (usage) return { exitCode: 0, output: usage };
      return { exitCode: 2, output: `ratchet: no help for "${topic}"\n\n${HELP}` };
    }
    case undefined:
      return { exitCode: 2, output: HELP };
    default:
      return { exitCode: 2, output: `ratchet: unknown command "${command}"\n\n${HELP}` };
  }
}
