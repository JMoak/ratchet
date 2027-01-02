# The `ratchet` command line

[Onboard a decision](onboarding.md) from an export, or read a ledger written by `JsonlLedger`.
The first path builds a record in shadow. The second says what that record can support.
Neither executes the action a gate recommends.

- [`init`](#init) drafts a map and a gate. [`ingest`](#ingest) turns an export or Claude Code
  transcripts into cases. [`validate`](#validate) checks what the gate would see and where its
  floors fire.
- [`shadow`](#shadow) replays the cases. [`freeze`](#freeze) records a person's approval.
  [`status`](#status) says where the gate stands and what comes next.
- [`referee`](#referee) gets a second opinion. [`schema`](#schema) and [`guide`](#guide) print
  the file contracts and the guide for a coding agent.
- [`report`](#report) gives each gate's [grade](#evidence-grades), calibration, fitted bar,
  coverage, models, failures and cost. [`check`](#check) tests the gate's promise in CI.
- [`replay`](#replay) tries a new policy on recorded verdicts. [`trail`](#trail) shows the
  answers behind each decision. [`review`](#review) records a person's answers blind.
- [`profile`](#profile) builds, shows or merges calibration profiles a new gate can borrow
  from. [`hook`](design/agent-hook.md#runbook) journals a coding agent's permission prompts.

From the repo, run `bun run ratchet` or `bun bin/ratchet.ts` in place of `ratchet`. Output is
plain text, markdown or JSON. The ledger readers work offline. Of the onboarding commands
only `shadow` and `referee` can send evidence to a provider, and only with `--live`.

| exit code | meaning |
| --- | --- |
| 0 | the command ran, including a dry run. For `check` the gate passed |
| 1 | `check` failed, `validate` found errors, or the person cancelled `freeze` |
| 2 | usage error, unreadable input or a command that could not run |

Exit 2 goes to stderr, other results to stdout. A ledger reader also warns on stderr about
damage it could read past. An internal error is exit 2 so CI can tell it from a broken promise.

```text
ratchet: earn automated decisions from a record, and read what the record shows.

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

Exit codes: 0 ok, 1 check or validation failed, 2 usage error or unreadable input.
```

`ratchet help <command>` prints the detailed usage. The onboarding commands also take
`--help` or `-h`. A value flag takes `--name value` or `--name=value`. Unknown flags and
repeated value flags are usage errors except for `--trust`, `--profile` and `profile build
--target`. The short help above shows common forms. The tables below give the defaults.

## One directory per decision

`--dir` supplies the [conventional file names](onboarding.md#the-path). Where a command
allows individual file flags, they override the corresponding paths in that directory.
A path passed explicitly is relative to the working directory unless absolute. On the
onboarding commands `--gate` names a **file**. On a ledger reader it names a **gate id**.

The examples use the directory printed by `bun run cases`. The
[walkthrough](../examples/cases/walkthrough.ts) generates `history.csv` and `later.csv`,
uses the finished map and gate in `examples/cases/` and simulates the judge, approval and
reviews. Its displayed `--live` runs inject `deskJudge()` and set `--budget 5`. A real
`--live` invocation uses the provider and can cost money. The walkthrough dates the later
export over the next 30 days, so the labels can be dated after the run. Excerpts marked
`...` omit output.

## `init`

```text
ratchet init <export> --dir <dir> [--task <id>] [--format csv|jsonl] [--json] [--force]
```

Profile the export locally. Write `map.json` and `gate.json` as drafts and `profile.json`
with the column measurements, export name and proposed roles. This profile describes a
file. A [calibration profile](#profile) describes a model.

| flag | default | meaning |
| --- | --- | --- |
| `<export>` | required | one CSV or JSON Lines file |
| `--dir <dir>` | required | write the three files here, creating the directory if needed |
| `--task <id>` | file stem | the task in both files and the initial gate id. The default replaces runs outside letters, digits, dot, underscore and hyphen with a hyphen, trims end hyphens and falls back to `decision` |
| `--format csv` or `--format jsonl` | by extension | override `.csv`, `.jsonl` or `.ndjson` |
| `--json` | off | print the profile, proposals, evidence mapping, open questions, decisions, paths and next step as one object. Still writes the files |
| `--force` | off | replace existing drafts and profile, including edits. Other files in the directory stay put |

```text
$ ratchet init history.csv --dir proposed
Read 2400 rows and 13 columns from history.csv.
Wrote map.json, gate.json and profile.json to proposed.

Proposed from the file alone, with no model. Each line is a guess and its reason: a wrong one costs an edit to map.json, so check them.

| Column        | Proposed as      | Why                                                                         |
| ------------- | ---------------- | --------------------------------------------------------------------------- |
| request_id    | id               | unique and filled on all 2400 rows, named like an id                        |
| customer_id   | group            | repeats (1168 values over 2400 rows), named like a customer                 |
...
| decision      | answer           | 3 values on every row, named like a decision, with values that read as one  |
| decided_by    | who decided      | named like who decided, 4 values                                            |
| decided_at    | answer time      | dated after requested_at on every row, named like when the case was decided |
| reversed      | recorded later   | named like an outcome                                                       |
...
What a model would be shown for each case (gate.json state.entries):

| Input         | Shown as  | How                                                                                                     |
| ------------- | --------- | ------------------------------------------------------------------------------------------------------- |
| requested_at  | operand   | not shown; other dates are counted in days up to it                                                     |
| purchased_at  | days      | whole days from purchased_at to requested_at, counted in code; add "window" to state it against a limit |
| amount        | band      | 45 or less / over 45 through 190 / over 190 through 450 / over 450                                      |
...
Next: ratchet ingest history.csv --dir proposed --preview
```

The first table says why a column looks like an id, time, group, answer, decider, input or
later observation. The second says what reaches the model. An operand enters a calculation
without appearing on its own. Bands follow the file's distribution until you replace them
with policy limits. Free text goes in an untrusted span.

`Not guessed` lists what only a person can settle. `selection.kind` and `answer.exposed`
start at `"unknown"`. Leaving them there costs evidence. Unsorted answer values or an empty
`answer.by.person` list stop ingest altogether. Check even the values already sorted as yes
and no. The draft has a placeholder question, `reversible: false`, no explicit floors, a
provisional `actAbove` and promise of 0.95 and one act per group. See the
[decisions before ingest](onboarding.md#step-by-step).

Exit 0 writes the drafts. Exit 2 covers usage, an unreadable or empty export, no usable id
or evidence, a write failure or an existing target without `--force`.

## `ingest`

```text
ratchet ingest <export> (--dir <dir> | --map <file> --cases <file> [--holdout <file>])
               [--format csv|jsonl] [--holdout-share <n>] [--preview] [--skip-invalid] [--json]
ratchet ingest --source claude-code (--dir <dir> | --cases <file> [--holdout <file>])
               [--home <dir>] [--project <text>] [--since <iso>] [--until <iso>]
               [--no-subagents] [--limit <n>] [--holdout-share <n>] [--preview] [--json]
```

Append [case events](design/cases.md#cases) to two JSON Lines files. Both forms read the
existing files to keep the split and avoid duplicates. They look for `gate.lock.json` in
`--dir`, otherwise beside the cases file, to date late arrivals. Neither asks a gate.

| common flag | default | meaning |
| --- | --- | --- |
| `--dir <dir>` | none | supply the conventional paths below. Without it supply `--cases` and, for an export, `--map` |
| `--cases <file>` | `cases.jsonl` in `--dir` | development cases and subsequent imports outside the holdout |
| `--holdout <file>` | `holdout.jsonl` in `--dir`, else beside `--cases` | separate destination for sealed cases |
| `--holdout-share <n>` | 0.3 | fraction of dated groups to seal on first import, at least 0 and below 1. Zero disables sealing |
| `--preview` | off | count new events without writing. Show up to three development cases for an export or three new unsealed calls for transcripts |
| `--json` | off | one summary object, with `preview` when requested and rejection details where applicable |

**Split.** With at least 20 dated groups the first import orders groups by first decision
time and seals the most recent fraction, rounded to the nearest group and leaving at least
one dated group for development. Undated members follow their group. Wholly undated groups
stay in development. A case without a group counts as its own group for this calculation.

An existing cases file fixes the split, even if no holdout was taken. Repeated cases keep
their side. New cases are `unsplit` unless they belong to an already sealed group. Those
stay sealed too, including undated calls, unless a known decision time is at or after the
freeze. Unsplit cases go in `cases.jsonl`. Even an unsplit case already present at approval
stays in development history.

### From an export

| export flag | default | meaning |
| --- | --- | --- |
| `<export>` | required | one CSV or JSON Lines export |
| `--map <file>` | `map.json` in `--dir` | column mapping and declarations about selection and answers |
| `--format csv` or `--format jsonl` | by extension | as for [`init`](#init) |
| `--skip-invalid` | off | keep rows that map successfully and list the rejections. This changes the population. Conflicting ids still stop the import |

A second import of the walkthrough's history gives

```text
$ ratchet ingest history.csv --dir .
Import: 2400 cases in 1168 groups, 1659 answers a fit can read by provenance (all answers by class: 1659 census), accuracy not yet established.
2400 rows read, 0 duplicates, 0 undated cases, decisions from 2026-06-01T08:23:00.455Z to 2026-11-28T07:47:52.584Z.
Selection: census (Every refund request the synthetic desk receives). Answers by route: 1659 direct.
Unanswered: 741 (529 skipped, 212 machine decisions, 0 without an answer mapping). Rejected: 0.
Kept the existing split.
Split: 1887 development (1302 eligible answers), 513 sealed in 350 groups, 0 unsplit. 0 new cases joined the holdout from previously sealed groups.
Appended 0 new events.
Next: ratchet validate --dir .
```

- **Import** counts distinct cases in this export and the named groups. **A fit can read by
  provenance** counts blind and census answers from a census or a uniform random draw,
  before the split, floors, gate-specific sources or even a model answer. It establishes no
  accuracy. The class counts include answers the fit cannot use.
- **Rows read** includes duplicates within this export. Two different rows under one id
  fail the import. On a later export a changed snapshot conflicts, but new answer and
  observation events can be appended. Dates cover decisions with a time. A separate line
  counts date-times for which the importer assumed UTC.
- **Selection** says which cases the export holds. **Route** says how answers were obtained.
  [Class](#label-sources-and---trust) also takes exposure into account.
- **Unanswered** cases stay in the population. `answer.skip` names a non-answer such as
  "escalated", a decider outside `answer.by.person` gives a machine ruling, and a map with
  no `answer` gives none. A machine ruling is an observation. **Rejected** rows could not
  be mapped at all. By default one such row stops the import with counts and example ids.
- **Split** counts incoming cases, including repeats. Only the development share of the
  eligible answers is shown there. **Appended** counts new events across both files. On
  the first pass the walkthrough wrote 7,412 events. This pass added none. **Next** drops
  `--preview` after a preview and otherwise points to validation.

### From Claude Code

Read `<home>/projects/<project>/<session>.jsonl` and subagent transcripts. Supply no export,
`--map`, `--format` or `--skip-invalid`. The
[transcript adapter](design/agent-hook.md#what-the-harnesses-give-and-what-they-do-not)
writes the same case files. It does not create a gate. See the
[example gate](../examples/cases/agent-tool.gate.json).

| source flag | default | meaning |
| --- | --- | --- |
| `--source claude-code` | off | use the transcript reader in place of a map |
| `--home <dir>` | `CLAUDE_CONFIG_DIR`, else the user's `.claude` directory | the directory containing `projects` |
| `--project <text>` | all | case-insensitive substring of the project directory name |
| `--since <iso>` | no lower bound | calls at or after this ISO date or date-time with zone |
| `--until <iso>` | no upper bound | calls strictly before this ISO date or date-time with zone |
| `--no-subagents` | off | leave out subagent files |
| `--limit <n>` | all | positive integer cap on calls in file order, by project and session name, parent before subagents. The population records the cap |

On a synthetic transcript with three calls, in the format used in
[the command tests](../tests/cli-ingest-claude-code.test.ts),

```text
$ ratchet ingest --source claude-code --dir tools --home transcripts --preview
Claude Code transcripts under transcripts\projects: 1 session in 1 project (1 session file, 0 subagent files, 2 kB, 6 lines).
Tool calls: 3 cases from 3 tool_use blocks seen (a case is a tool_use with an id, a name and an input, joined to its tool_result), 0 of them made by subagents, in 1 session, 2026-11-01T09:00:00.000Z to 2026-11-01T09:02:00.000Z.
Subjects: command 3. 0 had a secret shape replaced, 0 were cut.
A person decided 1 (1 approved, 0 rejected): the only answers, source claude-code:person.
A machine ruled on 2: classifier accept 2. Recorded as observations (decided_by, machine_answer), never as answers.
Not answers: 0 replies to the agent's own questions (AskUserQuestion, ExitPlanMode, EnterPlanMode), 0 aborted prompts, 0 decisions of a shape this version does not know.
No decision recorded: 0. Observed afterwards: 0 errored, 0 interrupted.
...
Import: 3 cases in 1 group (a group is a session), 1 answer a fit can read by provenance, accuracy not yet established.
Selection: census (Claude Code tool calls with a recorded result: 3 calls in 1 session under 1 project, 2026-11-01 to 2026-11-01, subagent calls included).
No holdout: 1 dated group, fewer than the minimum of 20.
Split of 3 new cases: 3 development (1 eligible answer), 0 sealed in 0 groups, 0 unsplit.
Preview: 8 new events. Nothing written. New cases:
...
```

`Tool calls` counts tool uses joined to a result. The tool-use id identifies the case, the
session its group. `Subjects` counts the scrubbed inputs and any redactions or cuts. Tool
output, file contents and conversation are left out. A recorded permission decision by a
person supplies an answer. Replies to the agent's own questions, cancellations, machine
rulings, errors and interrupts supply none. `Not usable` counts incomplete or duplicate
calls, `Not read` counts skipped lines and shapes, and `Left out by options` counts filters.
Check those counts before treating the read as a census. The split here counts **new** calls.
A repeated id stays as first read, even if the subject or transcript has since changed.

Both forms exit 0 on success, preview or a repeated import, including reported row
rejections with `--skip-invalid`. Exit 2 covers usage, input or map errors, conflicting
snapshots, a damaged lock, invalid destinations and write failures. The files are appended
separately, sealed first. Check both after a write failure.

## `validate`

```text
ratchet validate (--dir <dir> | --gate <file> --cases <file>) [--render <n>] [--json]
```

Check the gate against the unsealed cases of its task. All figures come from projecting
those cases and applying the actual floor rules. Nothing is written or sent.

| flag | default | meaning |
| --- | --- | --- |
| `--dir <dir>` | none | read `gate.json` and `cases.jsonl` here. Use the directory **or** both file flags |
| `--gate <file>` | required without `--dir` | the candidate gate file |
| `--cases <file>` | required without `--dir` | the unsealed cases. A path to `holdout.jsonl` is refused |
| `--render <n>` | 0 | first n successfully projected states, verbatim, in file order. The 3 in the short help is an example |
| `--json` | off | one object with findings, per-entry checks, floor counts and rendered states |

```text
$ ratchet validate --dir . --render 1
| Floor          | Action | Fired | Answered | Answers            |
| -------------- | ------ | ----- | -------- | ------------------ |
| large-refund   | review | 414   | 0        | -                  |
| outside-window | review | 856   | 675      | false 636, true 39 |

1887 of 1887 development cases projected. Floors leave 798 for the oracle.
0 without a group. A case without a group counts as a group of its own, which claims it is independent of every other case.
Unused inputs: currency.

Case R-00001
Refund request
plan: free
amount band: over 20 through 100 USD
amount: request (48.06 USD) is below refund limit (500 USD) by 451.94 USD
purchase age: age at request (7 days) is below refund window (30 days) by 23 days
prior refunds: previous refunds (0) is below limit (2) by 2

[untrusted reason]
We are closing the project this was for.
[/untrusted]
```

**Fired** counts each floor separately. **Answered** counts cases there with a usable
recorded answer from a class the gate admits, one per case, strongest class first and last
in file order within it. **Answers** splits that count by the truth of the question as
written. These are diagnostics. The 414 large requests have no such answer.

**Projected** counts successful state builds. **Floors leave** counts calls after all floors
together. A case can fire two floors and save only one call. A review floor can still leave
a call when the policy can refuse. **Without a group** is the number treated as independent.
**Unused inputs** lists fields in the cases the projection never reads. The rendered state
includes the delimiters around untrusted text.

A floor that never fires, or one that fires mostly where people would act on a judge question,
gets a warning. So does an entry that predicts the answer unusually well on its own or is
filled almost only for one outcome. Check when the field was recorded. The tests and cutoffs
are in [`src/cases/validate.ts`](../src/cases/validate.ts).

Exit 0 includes warnings alone. Exit 1 covers gate or case validation errors, including
placeholders, missing inputs, projection failures, incompatible answers or no matching cases.
Exit 2 covers usage, unreadable paths and invalid gate JSON.

## `shadow`

```text
ratchet shadow (--dir <dir> | --gate <file> --cases <file>) [--holdout <file>]
               [--ledger <file>] [--lock <file>] [--frozen] [--resume-pin]
               [--live] [--budget <usd>] [--limit <n>] [--json]
```

Replay the cases under a gate, with review as the baseline. [`replay`](#replay) re-rules
verdicts already bought. `shadow` can buy new answers and always records them in shadow.

These file flags apply to **both `shadow` and `freeze`**. Keep the paths distinct.

| file flag | default | meaning |
| --- | --- | --- |
| `--dir <dir>` | none | supply all five paths. Without it give `--gate` and `--cases` |
| `--gate <file>` | `gate.json` in `--dir` | draft or approved gate. With `shadow --frozen` the lock supplies the gate, so the file need not exist and the path defaults beside `--cases` |
| `--cases <file>` | `cases.jsonl` in `--dir` | unsealed cases, including later exports |
| `--holdout <file>` | `holdout.jsonl` in `--dir`, else beside `--cases` | optional sealed cases, counted at freeze and replayed only under a lock |
| `--ledger <file>` | `ledger.jsonl` in `--dir`, else beside `--gate` | existing decisions and labels, and the destination for live replay |
| `--lock <file>` | `gate.lock.json` in `--dir`, else beside `--gate` | approval, freeze time, pin and rollout checkpoint |

| replay flag | default | meaning |
| --- | --- | --- |
| `--live` | off | run the gate, append decisions with their states and attach labels. Under a lock, evaluate rollout and update its checkpoint |
| `--budget <usd>` | 0.50 | positive spend cap per UTC day across the ledger, including earlier runs |
| `--limit <n>` | all | positive integer cap on new gate requests across stages. Repairs do not use it |
| `--frozen` | off | require a lock and use the approved gate even if the draft changed |
| `--resume-pin` | off | [resume a paused replay](#when-the-recorded-model-changes) with the original model pin, preview only unless you add `--live` |
| `--json` | off | one object with dry-run, frozen and candidate flags, validation findings, counts by stage and next step. A frozen live run includes rollout and checkpoint |

Before a freeze the gate runs on development cases. An edited `gate.json` that differs from
the lock is a new candidate and takes that path too. With the matching lock, replay skips
new requests on development history, runs the sealed holdout first and then runs new cases
faced at or after `frozenAt`. A fast source clock or a later answer cannot make a known
case fresh. Within each stage replay takes the oldest first, ties by id, undated cases last.
An undated case cannot qualify as prospective.

**Checking older samples.** Run `ratchet status --dir <dir>` with the original case file
before relying on a sample collected under `ratchet.lock/1`. Preserve the order in which
snapshots first appeared. If the file was shortened or reordered, restore it first. If
status finds development cases among planned acts, keep the gate in shadow and review
the source clock and case files. A person can then use `ratchet freeze --dir <dir>` to
start a fresh sample. Replay leaves the old decisions on the ledger.

A dry run reads the ledger and counts pending work. It shows the first development state
and question where available, even when that case is already done. It neither spends nor
writes. Here the walkthrough has finished.

```text
$ ratchet shadow --dir .
Sealed holdout (513 cases)  would ask 0, already done 513, would repair 0
Prospective (600 cases)  would ask 0, already done 600, would repair 0
Left out 1887 development history cases from new requests.
First development state
...
Dry run. Nothing was sent or written.
Next  ratchet shadow --dir . --live
```

On the first live replay, before the freeze, the walkthrough printed

```text
$ ratchet shadow --dir . --live
Development (1887 cases)  asked 1887, already done 0, repaired 0, floored 1089, failed open 0, cost $0.0160
Development labels  blind 0, census 1302, moment 0, consequence 0
...
```

- **Asked** counts gate requests, including the 1,089 here that floors settled without a
  model call. **Failed open** counts errors that went to review. They can be asked again.
  **Cost** is this run's spend for the stage.
- **Already done** means the case has an answered or floored row for this gate, rubric, policy
  and evidence version with no eligible labels left to attach. **Repaired** counts existing decisions
  given missing labels without another request, including late answers and interrupted
  writes. These repairs run first, even on matching development rows after a freeze.
- **Labels** counts labels appended on this pass by class, including those on floored rows.
  **Invalid answers** cannot be read as a boolean, option or level of this question and are
  omitted. Validation errors on development cases stop a live run.
- A budget or request limit leaves work for another run. The dry count applies the request
  limit without predicting cost. **Next** gives the suggested command.

After the freeze the same command produced

```text
$ ratchet shadow --dir . --live
Sealed holdout (513 cases)  asked 513, already done 0, repaired 0, floored 304, failed open 0, cost $0.00418
Prospective (0 cases)  asked 0, already done 0, repaired 0, floored 0, failed open 0, cost $0
Left out 1887 development history cases from new requests.
Sealed holdout labels  blind 0, census 357, moment 0, consequence 0
Prospective labels  blind 0, census 0, moment 0, consequence 0
Rollout shadow  holding: 0 of 59 planned acts collected
Planned sample  0 of 59 acts, collecting.
...
```

**Rollout** is the controller's verdict. **Planned sample** is prospective. The 513 cases
just replayed contributed zero acts to it. See [`status`](#status) for the historical result.
Run `shadow --live` again after review to save a changed verdict. If no new requests remain,
saving it needs no provider key. Even a line saying `Rollout enforce` executes nothing here.
[The application](rollout.md#starting-from-an-export) decides whether to enforce.

**Live providers.** `shadow` asks the model named in the gate. `referee` takes its own
`--model`. An owner-qualified id uses OpenRouter and `OPENROUTER_API_KEY`. A bare Jev id
uses TypeSafe and `TYPESAFE_API_KEY`. Keys come from the environment. Check the rendered
evidence and agree to sending it and to the spend before running live.

Exit 0 includes a preview with reported findings, a budget or limit stop, a model pause,
failed-open rows and a rejected planned test. Exit 2 covers usage (including `--resume-pin`
without a pause), unreadable files, a missing required lock,
an invalid gate, failed live validation or missing model or credentials for pending requests.
If the lock changed during replay the newer lock stays in place and decisions already written
remain on the ledger.

### When the recorded model changes

A provider can serve a different model under the same name. Once a lock pins a model ID,
the first answer carrying a different ID or no ID pauses the replay. The ledger keeps the
answer and its cost. The runner skips its labels and never asks that
case again under this configuration. Ordinary runs send no more cases, even after a restart
or a lost checkpoint write. They can still repair labels on eligible rows.

Restore the model named in the lock. Preview the remaining work, then try one new case if
you agree to the cost and the transfer of its data.

```sh
ratchet status --dir refunds
ratchet shadow --dir refunds --resume-pin
ratchet shadow --dir refunds --resume-pin --live --limit 1
```

The first matching model answer clears the pause. Continue with ordinary `shadow --live`.
A mismatch pauses again. A failed request is retryable and a floor can settle a case without
calling the model. Neither clears the pause. If there are no unused cases, ingest new
decisions made after the freeze. If the gate file has changed, add `--frozen` to both
`shadow` commands to select the approved gate.

`shadow --json` and `status --json` report `pinMismatch` while paused. It includes `expected`,
`recorded` (`null` for a missing ID), `stage`, and `remaining` counts for `holdout` and
`prospective`, including retryable failures and cases beyond `--limit`. The stage count
`excludedByPin` includes mismatches in `asked` or `already`, even after recovery. In the SDK
pass `resumePin: true` to `previewCases` or `shadowCases` for the same recovery.

The check can only compare IDs reported by the provider. It cannot detect a model change
behind an unchanged ID. A lock without a pin warns that checking is unavailable.

## `freeze`

```text
ratchet freeze (--dir <dir> | --gate <file> --cases <file>) [--holdout <file>]
               [--ledger <file>] [--lock <file>] [--act-above <p>] [--approved-by <name>]
```

Ask a person to approve one gate and start a fresh evidence phase. Uses the five
[file flags above](#shadow), validates against the development cases, reads matching
development decisions in the ledger and counts sealed snapshots for this task. No model
is asked. Standard input must be a terminal.

| flag | default | meaning |
| --- | --- | --- |
| `--act-above <p>` | propose a bar | set the bar by hand, from 0 to 1 and above `refuseBelow` if set. Skips fitting, so a person can freeze before any labels exist |
| `--approved-by <name>` | unnamed | record a nonempty name on one line. Approval still requires typing the exact gate id |

First check the task, question, state mapping, reversibility, each floor's rule and reason
and the [counts where it fires](#validate). **Selection** breaks out how many cases each
population contributed and how many entered the fit. **Development answers** counts answer
events. **Groups declared** says how many cases still count as independent on their own.

```text
$ ratchet freeze --dir . --approved-by walkthrough
Freeze gate refund.approve for refund.approve
...
Selection  census, 1887 cases, 627 used for fitting. Population  Every refund request the synthetic desk receives
Development answers  blind 0, census 1302, moment 0, consequence 0.
Groups declared. 0 cases without a group are treated as independent.
Bars fitted on 627 eligible development rows (blind 0, census 627).
Preset bars meeting the 95.0% promise by the exact one-sided 95.0% lower bound on groups.
Pass estimates assume independent acts and may be optimistic because the same rows were used to choose the bar.
| Bar             | Acts (rows)     | Wrong groups | Lower bound | Est. pass |
| --------------- | --------------- | ------------ | ----------- | --------- |
| 0.55            | 505/627 (80.5%) | 13/416       | 95.1%       | 14.3%     |
| 0.60            | 505/627 (80.5%) | 13/416       | 95.1%       | 14.3%     |
| 0.65            | 501/627 (79.9%) | 11/414       | 95.6%       | 19.1%     |
| 0.70            | 498/627 (79.4%) | 9/412        | 96.2%       | 25.3%     |
| 0.75            | 494/627 (78.8%) | 7/409        | 96.8%       | 33.6%     |
| 0.80            | 492/627 (78.5%) | 6/409        | 97.1%       | 39.0%     |
| 0.85            | 477/627 (76.1%) | 4/402        | 97.7%       | 51.6%     |
| 0.90            | 470/627 (75.0%) | 2/399        | 98.4%       | 69.1%     |
| 0.95 (proposed) | 450/627 (71.8%) | 1/384        | 98.8%       | 79.4%     |
Moving from 0.55 to 0.95 reduces coverage from 80.5% to 71.8% (55 fewer rows) and raises the estimated chance of passing the planned test from 14.3% to 79.4%.
Even the best estimated chance of passing falls short of 80%.
Wilson scan  0.606089457375656  acts on 505/627 rows (80.5%).
Policy  {"actAbove":0.95}
Promise 95.0%. Planned sample needs 59 acts at 95.0% confidence, 0 errors allowed, at most 1 per group.
Read blind, census labels under confirm-wrong.
Sealed holdout  513 cases.
Model requested  typesafe/jev-1.13. Recorded pin  sim/desk-judge-1.
Approver  walkthrough.
Froze refund.approve at 2026-12-17T15:16:41.782Z with act bar 0.95.
...
```

The table compares preset edges above the refusal bar whose individual exact one-sided
bounds reach the promise ([`src/cases/bar.ts`](../src/cases/bar.ts)).

- **Bar** is the minimum probability of being right to act. **Acts (rows)** is coverage
  among the 627 eligible, labelled development rows the model answered. It excludes
  requests a floor settled and cases without a readable label.
- **Wrong groups** counts each group with an act at this edge once and counts it wrong if
  any such act was wrong. **Lower bound** uses those groups. At 0.95 the 450 acts came
  from 384 groups, of which one contained a wrong act.
- **Est. pass** uses the Jeffreys add-half estimate, `(right groups + 0.5) / (groups + 1)`,
  in the binomial probability of at most the planned errors in the planned number of acts.
  It assumes independence and reuses the rows that chose the bar. It cannot qualify a gate.
  The proposal is the lowest passing edge with at least an 80% estimated chance, otherwise
  the edge with the best chance, ties to the lower edge. Here even 0.95 falls just short
  of 80%. The lines below the table give the coverage cost of moving up.
- **Wilson scan** is the [report's fit](#report) on rows, with at least 30 above the bar.
  It supplies the proposal if no preset edge qualifies. With neither, collect more evidence
  or set `--act-above`. A manual choice changes no requirement of the prospective test.
- **Policy** is what will be written. **Promise** gives the sample size, confidence,
  permitted errors and cap per group. **Read** names the label classes and rule.
  **Model requested** is the provider id in the file. **Recorded pin** is what the
  development answers actually recorded. Multiple recorded models stop a freeze. Without
  a recorded pin the rollout is unpinned.

**Upgrade readers first.** Approval writes the chosen policy back to `gate.json` and saves
`gate.lock.json` as `ratchet.lock/2`. Older readers only understand `ratchet.lock/1`.
The new format records the gate, evidence version, freeze instant, approval record, pin
when available and initial [checkpoint](rollout.md#checkpoints-and-restart). It requires
the checksummed `skewedHistory` list even when empty.

Replay preserves a version 1 lock when it updates the checkpoint. Only a new approval
starts a new phase with version 2. The sealed holdout retains its earlier readers.

Exit 0 freezes. A different reply or end of input cancels with exit 1 and writes nothing.
Exit 2 covers usage, piped input, invalid files, insufficient evidence for an automatic bar,
a gate or lock changed during approval, or a write failure. There is no `--json` approval.

## `status`

```text
ratchet status [--dir <dir>] [--map <file>] [--gate <file>] [--cases <file>]
               [--holdout <file>] [--ledger <file>] [--lock <file>] [--json]
```

Read the decision directory at any step, with no oracle and no writes. A status can say
that a gate qualified before another live replay has saved the result.

| flag | default | meaning |
| --- | --- | --- |
| `--dir <dir>` | none | look for the six files below. Supply a directory or at least one file flag |
| `--map <file>`, `--gate <file>` | `map.json`, `gate.json` | proposed declarations and gate |
| `--cases <file>`, `--holdout <file>` | `cases.jsonl`, `holdout.jsonl` | count unsealed cases and sealed snapshots. Sealed contents are never printed |
| `--ledger <file>`, `--lock <file>` | `ledger.jsonl`, `gate.lock.json` | replay progress and evidence, with the approved plan where the gate matches |
| `--json` | off | one object with `stage`, `files`, `problems`, `evidence`, `waiting`, `next` and the available case, freeze and sample counts |

The heading gives the stage. In `--json` the same stages have short names.

| stage | what it means |
| --- | --- |
| `start` | neither gate nor map is present. Start with `init` |
| `draft` | the gate or map needs work, or there are no cases and no map. Check `Problems` and `Next` |
| `ingest` | the map and gate parse but there are no readable cases yet. Check `Waiting on a person` before importing |
| `develop` | replay is due or the evidence does not yet support a bar. Inspect the question and inputs or collect more cases |
| `freeze` | no development requests remain and a fitted or fixed-sequence bar is available. A person can consider freezing |
| `frozen` | the gate matches the lock and requests remain or replay is paused at the model check. This takes precedence over the test result |
| `qualifying` | the frozen replay is caught up and the prospective sample is still filling |
| `labels` | all prospective slots are filled and at least one still needs a label or adjudication |
| `qualified` | the prospective test passed. Enforcing in the application is a person's decision |
| `rejected` | the prospective test failed. This configuration stays in shadow |

```text
$ ratchet status --dir .
refund.approve in .: qualified: the planned test passed

Files     map, gate, cases, holdout, ledger, lock
Cases     1887 development, 513 sealed, 600 decided after the freeze
Answers   1709 a fit can read (census 1709), 778 unanswered
Frozen    2026-12-17T15:16:41.782Z by walkthrough, act above 0.95 (exact), model sim/desk-judge-1
Planned   59 acts, passed

Evidence
  - measured as of 2026-12-27: exact 95% lower bound 95.05% >= promised 95.0% on a planned sample of 59 acts, 0 wrong (labels: blind 17, census 42)
  - historical backtest passed. backtested as of 2026-12-17: agreed with the recorded answers on 59 of 59 planned historical acts from 59 groups (labels: blind 9, census 50); exact 95% lower bound 95.05% >= promised 95.0%, assuming independent groups and correct labels; historical evidence, shadow only
  - rollout: live: 0 current-phase audited rows; audits are off, so nothing can demote this gate

Next
  (no command)
      yours: the planned test passed. Enforcing is your decision and happens in your application: load gate.lock.json with gateFromLock(engine, lock) over this ledger, call gate.rollout.evaluate(), and honour gate.ask(project(input)). Turn audits on so the gate can be demoted by evidence.
```

- **Files** lists those present. **Cases** separates history, sealed cases and decisions
  made since a matching freeze. **Answers** reads the unsealed case file, including later
  exports. It takes the best answer per case (blind, census, moment, consequence in that
  order, last within a class). The parentheses include all those answers. **A fit can read**
  also requires a class the gate admits and census or random selection. **Unanswered** means
  no case answer, even if a later blind review labelled the ledger row.
- **Frozen** gives the time, approver if named, bar and how it was chosen (`exact`, `fitted`
  by the Wilson scan or `manual`), and recorded pin. A changed gate is a development
  candidate. Replay the approved gate with `shadow --frozen`. **To replay** counts the requests
  an ordinary run would make. During a [model pause](#when-the-recorded-model-changes) it is
  zero. **Waiting on a person** shows the model IDs and cases left to ask.
- **Planned** counts prospective acts after retries and group caps. While collecting, after
  at least a day and one act, the pace is acts divided by days since the freeze. Days left
  rounds the remaining acts at that pace up to whole days. A complete sample can still need
  [review](#review). No partial pass is announced.
- **Evidence** gives the [grade](#evidence-grades). In development it also compares the
  Wilson and grouped fixed-sequence bars. Under a lock it can report the historical test
  alongside the prospective result and the controller's reason. A historical pass alone
  never makes the stage `qualified`.
- **Problems** lists findings. **Waiting on a person** includes unsettled declarations.
  **Next** marks a step `yours` (`actor: "person"`) for a declaration, approval, blind
  review, consent to send data and spend money, or the decision to enforce. `anyone`
  includes an agent. `(no command)` means there is a decision or edit to make.

Exit 0 means a status was produced, including reported problems and a rejected test.
Exit 2 means the command could not run, for instance bad usage or an unreadable ledger.

## `referee`

```text
ratchet referee (--dir <dir> | --gate <file> --ledger <file>) --model <id>
                [--live] [--budget <usd>] [--limit <n>] [--json]
```

Ask another model family the same question on each stored state. Code compares the two
leading answers. The second model sees neither the first answer nor the recorded label.

| flag | default | meaning |
| --- | --- | --- |
| `--dir <dir>` | none | supply both file paths. Otherwise give both explicitly |
| `--gate <file>` | `gate.json` in `--dir` | gate id and question to match, including the rubric hash |
| `--ledger <file>` | `ledger.jsonl` in `--dir` | read decisions and, when live, append the referee's shadow rows |
| `--model <id>` | required | a different [model family](#evidence-grades) from the primary. Two pins of one family are refused |
| `--live` | off | send stored states to the [provider](#shadow). A preview compares existing pairs and writes nothing |
| `--budget <usd>` | 0.50 | positive spend cap across this ledger per UTC day |
| `--limit <n>` | all | positive integer cap on new requests, in ledger order |
| `--json` | off | one object including stage counts, pairs, disagreements by model pair, sentences and agreement table |

The inputs are the gate file and ledger. A sealed case is in reach only after a frozen
replay recorded it. The reader skips fixed, failed-open and combined rows and rows without a
stored state. It checks the state hash and model family. The second gate is `<gate>.referee`.
Each row points back with `of:<decision id>`. A successful pair need not be bought again.
No label, lock or case file is written.

With a second simulated judge injected into the command on the walkthrough ledger,

```text
$ ratchet referee --dir . --model sim/second-1 --live --limit 100
refund.approve.referee (sim/second-1)  asked 100
  development  asked 100, already answered 0
  holdout  asked 0, already answered 0
  prospective  asked 0, already answered 0
Failed open 0. Cost $0.00200.
More rows remain beyond --limit.
Pairs compared  100. Leading answers differed on 1.
borrowed as of 2026-12-17: sim/desk-judge-1 and sim/second-1 disagree on 1.0% of 100 pairs, so at least one of the two judges is wrong on at least 1.0% of them; this is not this gate's error rate
Agreement with recorded answers on 79 pairs with labels eligible for fitting
|                | Referee agreed | Referee disagreed |
| -------------- | -------------- | ----------------- |
| Gate agreed    | 72             | 0                 |
| Gate disagreed | 1              | 6                 |
Rows where both judges are wrong together are invisible to disagreement. Agreement with the record cannot reveal an error shared by all three.
```

**Asked** is new work, **already answered** is work reused, and **pairs compared** includes
both where the two answers can be paired. The disagreement line for each pair of pins needs
no labels. Here at least one judge is wrong on at least one pair. The table asks a different
question on the 79 pairs with a usable unselected label. Rows say whether the gate agreed
with the recorded answer, columns whether the referee did. Both disagreed with the record
six times. Neither agreement nor disagreement establishes which answer was right.
[`review --nominated`](#review) offers contradictions to a person.

Exit 0 includes dry runs, budget or limit stops and failed-open requests. Exit 2 covers
usage, bad inputs, a conflicting gate id, an unverifiable or same-family model, a state
hash mismatch or missing credentials for new live requests.

## `schema`

```text
ratchet schema <case|map|gate>
```

Print one JSON Schema (2020-12) from the package. `case` describes one event line, `map`
an export mapping and `gate` a gate file. The name is required. There are no file or output
flags, no input files and no writes. Cross-field checks such as a floor referring to an
absent entry still belong to `ingest` and `validate`.

```text
$ ratchet schema case
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "urn:ratchet:schema:case:1",
  "title": "ratchet.case/1",
...
```

Exit 0 prints the schema. A missing, unknown or extra argument is exit 2.

## `guide`

```text
ratchet guide [--path]
```

Read the packaged [onboarding skill](../skills/ratchet-onboard/SKILL.md) and print its
Markdown. The only option, `--path` (off by default), prints the absolute directory
containing `SKILL.md` so a harness can load it. Neither form installs anything, reads a
decision directory or writes a file.

```text
$ ratchet guide
---
name: ratchet-onboard
description: Onboard a decision into ratchet from an export of decisions people already made. Use when someone has a CSV or JSON Lines file of past decisions (refunds, approvals, triage, moderation, tool permissions) and wants a gate that could make that decision automatically at a measured accuracy, or asks to run ratchet init, ingest, validate, shadow, freeze or status.
---

# Onboard a decision from decisions already made
...
```

Exit 0 prints the guide or directory. Exit 2 means bad usage or a missing or unreadable
packaged skill.

## How rows become gates

Rows are grouped by `gateId`. Ledgers written before gates existed have no gate id;
`JsonlLedger` reads those rows as `adhoc:<questionId>`, and a row with no gate id at all is
grouped by its question id.

A battery writes one row per member plus a combined row that carries the ruling and the label
(`combined: true`, same `requestId`). The combined rows are the gate. Each member's rows are
listed separately as `<gate>/<question>`, marked `(member)` in the report, so every member can
be calibrated on its own against the battery's truth. Any of these keys can be passed to
`--gate`.

## Reading a frozen gate

[`report`](#report), [`check`](#check) and [`trail`](#trail) share these inputs. They read
the files without changing them.

| input | default | meaning |
| --- | --- | --- |
| `<ledger>` or `--ledger <file>` | `ledger.jsonl` in `--dir`, else beside an explicit `--lock` | give the ledger once. A path alone reads no lock, even when one sits beside it |
| `--dir <dir>` | none | supply the ledger and look for `gate.lock.json`. A directory without a lock works before freeze |
| `--lock <file>` | `gate.lock.json` in `--dir` | use this approval and checkpoint. An explicit lock must exist. A present but unreadable or invalid lock always fails |

A lock supplies the gate id, question and policy hashes, evidence version, promise,
confidence, error allowance, group cap, label sources, adjudication rule, model pin when
recorded and the phase boundary. The grade reads that configuration even if a newer draft
has rows on the same ledger. It uses the full history to find the phase boundary and prior
reads of the holdout. A new batch, a `check` window and a `trail` request filter cannot move
the start of the sample. The lock need not be accompanied by `gate.json`.

With a lock, a conflicting `--gate`, `--target` (`--promise` for `check`) or `check --model`
against a recorded pin is exit 2. Matching values are allowed. Any `--trust` override is
refused. A lock without a pin can still be checked against an explicit `--model`.

```text
$ ratchet check --dir . --promise 0.98
ratchet check: --promise conflicts with locked promise 0.95
Run "ratchet help check" for usage.
```

Here is the plan line from the walkthrough, including the actual model the simulation
recorded. The 30 is the minimum for an estimate, independent of the planned 59.

```text
$ ratchet report --dir . --exact-bar
...
Plan for 95.0%: 59 acts at 95.0% confidence, 0 errors allowed, at most 1 per group (tag prefix "group:"), labels blind, census under confirm-wrong, model sim/desk-judge-1. Estimated needs 30 labelled unselected rows.
...
```

Without a lock the readers have only the ledger and the flags. They cannot recover the
approved plan from a target. In particular, counting every qualifying row can give a
different answer from counting the first act of each customer. Use the lock for a frozen
gate. Keep the lock with its own ledger. In particular the readers take a null checkpoint
boundary as the start of the ledger. Only [Rollout](rollout.md#checkpoints-and-restart)
verifies the witness on the first row when restoring an empty start. A `measured` line
alone cannot verify a restart.

## Label sources and `--trust`

A label is only as good as the route it arrived by, so each label's `source`
(`<channel>:<kind>[:<name>]`) has a trust class, and each class is read differently
(`src/ledger/sources.ts`):

| class | meaning | default sources | fits a bar, `check` accuracy | counted in `labelled` |
| --- | --- | --- | --- | --- |
| `blind` | judged before a suggestion was shown | `review:blind`, `review:blind:<name>`, `case:blind:<source>` | yes | yes |
| `census` | a direct answer given unaided | `keywork:person`, `claude-code:person`, `codex:person`, `case:census:<source>` | yes | yes |
| `moment` | assisted, or exposure unknown | `desk:assisted`, `case:assisted:<source>` | no | yes |
| `consequence` | inferred or observed later | `accepted:*`, `reverted:*`, `silence:*`, `case:inferred:<source>`, `case:outcome:<source>` | no | no, its own `consequence` column |
| `unknown` | no source at all | every row written before sources | yes, as before | yes |
| `unregistered` | a source is present but malformed, or no entry names it | `Reverted:git`, `accepted:`, `hook:inferred`, `sms:reply` | no | no |

These are ledger-only defaults. A gate file admits blind and census by default and can
narrow that list. A locked report uses the plan's classes for `labelled` too.

For an imported answer, `ledgerSource` in [`case.ts`](../src/cases/case.ts) appends the
original source after a kind the code derives. With `exposed: false`, `route: "review"`
gives `case:blind` and `"direct"` gives `case:census`. With exposure true or unknown either
gives `case:assisted`. Routes `inferred` and `outcome` always give `case:inferred` and
`case:outcome`. A case observation supplies no label. Selection is separate. Even an
unaided answer on a targeted or undescribed import cannot fit a bar or fill a planned slot.

A source is looked up by `channel:kind`, then `channel:*` (case matters). Only an absent source
is `unknown`, which reads exactly as an unsourced label always has, so a ledger written before
sources reports the same numbers. A present source that does not parse or that no entry names is
`unregistered`: no fit, grade, `check` or acceptance test reads it, because a mistyped or
invented route is not evidence that the label was given blind (e2e T4-09; before, such labels
read as `unknown` and promoted a gate). Every source this repository writes is registered. To
use labels from a new route, register it with `--trust <prefix>=<class>` here, or `labelTrust`
in code, and bump the gate's `evidenceVersion`.

Without a lock, `report`, `check` and `trail` take `--trust <prefix>=<class>`. Each use lays
one entry over the defaults. The prefix is `channel:kind` or `channel:*`.

```sh
ratchet report sim.jsonl --trust desk:assisted=census --trust "sms:*=moment"
```

The report prints the entries it was read with (`labelTrust` in the JSON) and `check` appends
them to its line. Reclassifying a source changes which labels fit a bar, so bump the gate's
`evidenceVersion` when the change is meant to last; in code the same lever is
`EngineOptions.labelTrust`. A malformed prefix, a class not in the table or a prefix given twice
is a usage error.

## Evidence grades

`report`, `check` and `trail` read the strongest grade the evidence supports through
[`gradeOf`](../src/ledger/evidence.ts). In descending order,

| grade | what it is | what it may do |
| --- | --- | --- |
| `measured` | the first eligible acts of a prospective shadow phase passed the plan's exact one-sided Clopper-Pearson test | promote through `Rollout` |
| `backtested` | the first configuration to read a sealed historical holdout passed the same test on its first eligible acts | justify the prospective test, shadow only |
| `estimated` | a 95% Wilson interval on at least `--min-estimated` (default 30) labelled unselected rows of trusted sources, recorded under the gate's current policy, rubric and evidence version | raise a bar, demote, schedule a plan; never enable act, because it is read again with every new label |
| `borrowed` | evidence that is not this gate's labels: a profile built from other ledgers, or the disagreement of two judges from different model families | shadow only |
| `none` | fewer rows than any grade needs | nothing; it says why |

The grade reads the whole history, never `check`'s `--window`. A planned sample is fixed
in ledger order before its labels are read, with repeated states counted once and groups
capped as the plan says. A row marked `origin:history` cannot fill a prospective slot.
Development history can support an estimate. Sealed history is reserved for the backtest
and is excluded even from the fallback fit on all rows.

[A lock](#reading-a-frozen-gate) supplies the plan and phase. Without one the target is
`report --target`, `check --promise` or `trail --target`, at 95% confidence with no errors
allowed. The newest row's policy, rubric and evidence version identify the configuration.
The shadow rows since its last enforce row form the phase, or, for a gate now enforcing,
the shadow rows that preceded enforcement. `check --model` pins the planned sample.
A battery member cannot qualify on its own. No finite sample bounds a promise of 1.

For a ledger-only estimate the current configuration is the newest row's evidence version,
a policy used by its newest request and each question at its newest policy and rubric.
Labels earned under an older configuration describe a gate that no longer answers, so they are
counted (`older` in the JSON, and a clause at the end of the sentence) and never read, and a
changed rubric or a looser policy starts from no evidence. Policy and rubric are matched per
question so that a gate asking many (a `relevance` pass asks one question per item, and a gate
may give each question a policy of its own) keeps every question's rows. A rubric edit that
keeps its question id changes its hash, so it leaves the old rows behind, and a policy the
newest request did not use retires its rows even on questions asked once each (a loosened
`relevance` gate). A rubric edit that also renames the question is a new question, and the old
one's rows stay current until the gate's `evidenceVersion` moves: bump it when you rename;
`report` and `check` name such a question on a single-question gate, with the count and
last date. Two policies alternating on one question are two configurations, so the grade reads
whichever the newest row used. Keep one evidence version per gate: evidence versions
interleaved request by request make the grade flip with each request, and an evidence version
given per question retires every question but the one asked last. Borrowed evidence comes from a
[profile](#profile) offered with `--profile`, lent until the gate's own labels grade it
estimated. [`referee`](#referee) measures disagreement on pairs of decisions. The library's
`disagreement(rows)` compares two members on a compound row.

Each sentence opens with the grade. These lines come from `report` on the simulated
[example ledger](#the-example-ledger) and smaller fixtures made from its rows.

- **measured** gives the bound, promise, sample size and errors.
  `measured as of 2026-12-17: exact 95% lower bound 98.01% >= promised 98.0% on a planned sample of 149 acts, 0 wrong (labels: unsourced 149)`
- **backtested** gives agreements, acts and groups and states the assumptions.
  `backtested as of 2026-12-17: agreed with the recorded answers on 59 of 59 planned historical acts from 59 groups (labels: unsourced 59); exact 95% lower bound 95.05% >= promised 95.0%, assuming independent groups and correct labels; historical evidence, shadow only`
- **estimated** gives the interval and width. Where applicable it also counts the rows
  from replayed history (`history` in JSON).
  `estimated as of 2026-12-17: 76.4% right on 250 labelled unselected rows (labels: unsourced 250), 95% interval 70.8% to 81.2%, 10.5 points wide, not a planned sample`
- **borrowed** names the donor. `0 rows here` means no rows here contributed to the
  borrowed bar. A gate whose recorded bar source no longer matches its model or question
  kind gets `borrowed (stale)`.
  `borrowed as of 2026-12-17: bar 0.850 from profile 2fe879e2, donor 300 rows of gate bash.safe in ledger sim.jsonl, 2026-12-17 to 2026-12-17, 0 rows here`
- **none** says what is missing.
  `none: 12 labelled unselected rows; estimated needs 30`
  It can also count older labels, targeted-only reviews and cases excluded by selection.

`labels:` counts the sample by trust class, omitting empty classes. An absent source
(`unknown` in JSON) prints as `unsourced`. An exact grade is dated by the latest label
that settled the sample, an estimate by the newest label read and a borrowed grade by the
donor or the paired evidence. The date can therefore differ from the day the command ran.

For disagreement, read the [referee's sentence](#referee) as a lower bound on the share of
pairs on which at least one judge is wrong. The gate itself could be right on every such
pair. Two pins of one family cannot give this second opinion. `modelFamily` drops the owner
prefix and uses the first model name token, so `typesafe/jev-1.13` and `jev-1.14-fp8` are
both `jev`, and Claude variants are all `claude`.

### Reading a historical backtest

A backtest can be worth reporting when it earns no grade or a stronger grade takes
precedence. The ledger readers print it separately in that case. Here are the backtest
lines from four synthetic histories with the same 59-act plan.

```text
$ ratchet report collecting.jsonl --target 0.95
...
  - historical backtest collecting: 42 of 59 planned acts
...

$ ratchet report waiting.jsonl --target 0.95
...
  - historical backtest awaiting labels: 3 of 59 planned acts
...

$ ratchet report failed.jsonl --target 0.95
...
  - historical backtest failed as of 2026-12-17: 1 wrong of 59 planned acts from 59 groups (0 allowed, labels: unsourced 59), exact 95% lower bound 92.21% < promised 95.0%
...

$ ratchet report again.jsonl --target 0.95
...
  - historical backtest refused: holdout re-read, 1 earlier configuration of this gate already saw these cases
...
```

- `collecting` counts eligible acts in hand. It gives no partial result.
- `awaiting-labels` counts **missing** labels in the full draw. Where applicable it breaks
  out disputes awaiting adjudication and acts with only sources the plan cannot read.
  [`review --planned`](#review) can supply blind labels if the plan admits them.
- `failed` gives errors against the allowance, sources, groups and the bound that fell
  short. A different, weaker grade may still describe development.
- `re-read` counts distinct earlier configurations of this gate that saw any of the same
  sealed cases, including decisions that never acted. Resuming the first configuration
  preserves its test. A later configuration needs
  [fresh cases](design/evidence-grades.md#one-look-at-history).
- `passed` gives the `backtested` sentence. When `measured` takes precedence the historical
  pass still appears under it, as in [`status`](#status).

In JSON the separate `backtest` has `status` and `plan`. While collecting it carries `acts`
and the `sample` ids so far. While waiting it carries the fixed `sample`, `unlabelled` and
where applicable `untrusted` and `awaitingAdjudication`. A re-read has `priorConfigurations`
instead of a sample. A completed test carries the exact figures and `groups`.

## The example ledger

The ledger examples below use `sim.jsonl`, a temporary fixture made with `SimOracle` in
shadow, with a label on every answered decision. The three gates use the following
simulations.

- `bash.safe`: a judge gate with `actAbove: 0.9`. 300 rows from a slightly underconfident
  model (`sim-p0.93-rho0`, seed 20261217, temperature 0.8), then 12 rows that failed open
  on HTTP 503, 4 that timed out and 120 from an overconfident model (`sim-p0.85-rho0`,
  seed 20261218, temperature 1.8). The first 300 cases were safe. Every fourth case in
  the last 120 was unsafe.
- `ticket.route`: a five-way pick with `actAbove: 0.85`, accuracy 0.78, seed 20261219 and
  temperature 2.
- `stop.done`: a three-question battery (tests pass, claims match, scope kept) pooled in
  log-odds, with `actAbove: 0.95`, accuracy 0.93, seed 20261220 and temperature 0.8.

## `report`

```text
ratchet report [<ledger> | --ledger <file>] [--dir <dir>] [--lock <file>] [--gate <id>]
               [--target <p>] [--min-support 30] [--min-estimated 30] [--trust <prefix>=<class> ...]
               [--profile <file> ...] [--exact-bar [--group <tagPrefix>]] [--json]
```

| flag | default | meaning |
| --- | --- | --- |
| `--dir <dir>` | none | read `ledger.jsonl` and the lock if present. See [Reading a frozen gate](#reading-a-frozen-gate) |
| `--ledger <file>` | see above | override the ledger path, or give it positionally |
| `--lock <file>` | `gate.lock.json` in `--dir` | use the approved gate, promise, plan, phase and recorded pin. Conflicting flags and `--trust` are refused |
| `--gate <id>` | locked gate, else all | one gate, plus its battery members if it has any |
| `--target <p>` | locked promise, else 0.98 | what acting above the bar must deliver, and the promise for both exact grades |
| `--min-support <n>` | 30 | labelled rows the bar needs at or above it |
| `--min-estimated <n>` | 30 | labelled unselected rows of the current configuration an estimated grade needs |
| `--trust <prefix>=<class>` | the defaults | without a lock, read a label source as a trust class. Repeatable |
| `--profile <file>` | none | a [calibration profile](#profile) a gate may be graded borrowed from until its own labels grade it estimated; repeatable |
| `--exact-bar` | off | one extra line under each gate's act bar: the exact fixed-sequence bar on the same rows (below) |
| `--group <tagPrefix>` | lock's group prefix, else none | with `--exact-bar`: rows sharing a tag that starts with the prefix (for example `session:`) count as one observation; refused without `--exact-bar` |
| `--json` | off | JSON instead of markdown; with `--exact-bar` each gate also carries `exact` (`bar` and `leftOut`) |

Exit 0 prints the report. Exit 2 covers bad inputs, an unknown gate or a
[lock conflict](#reading-a-frozen-gate). Without a lock the defaults are `REPORT_DEFAULTS`
in `src/ledger/evidence.ts`, shared with `Gate.report()` and `Engine.report()`.

```text
$ ratchet report sim.jsonl
```

```text
# ratchet report: sim.jsonl

1286 rows in 6 gates. Act bars keep a 98.0% promise at the lower end of a 95% Wilson interval, with at least 30 labelled rows at or above them.
Grades: measured on a planned sample for a 98.0% promise (exact 95% bound, no wrong act allowed); estimated on at least 30 labelled unselected rows of the current configuration (95% Wilson interval).

## Calibration and fitted bar

| gate                      | grade     | rows | older | labelled | unselected | consequence | targeted only | observed | expected | posture        | ECE   | Brier | act bar | point | coverage | fitted on        |
| ------------------------- | --------- | ---- | ----- | -------- | ---------- | ----------- | ------------- | -------- | -------- | -------------- | ----- | ----- | ------- | ----- | -------- | ---------------- |
| bash.safe                 | measured  | 436  | 0     | 420      | 420        | 0           | 0             | 89.0%    | 90.5%    | calibrated     | 0.032 | 0.090 | none    | 0.257 | -        | unselected (420) |
| ticket.route              | estimated | 250  | 0     | 250      | 250        | 0           | 0             | 76.4%    | 87.4%    | overconfident  | 0.110 | 0.165 | none    | 0.988 | -        | unselected (250) |
| stop.done                 | estimated | 150  | 0     | 150      | 150        | 0           | 0             | 100.0%   | 99.7%    | calibrated     | 0.003 | 0.000 | none    | 0.022 | -        | unselected (150) |
| stop.done/tests (member)  | estimated | 150  | 0     | 150      | 150        | 0           | 0             | 92.7%    | 90.0%    | underconfident | 0.065 | 0.060 | none    | 0.794 | -        | unselected (150) |
| stop.done/claims (member) | estimated | 150  | 0     | 150      | 150        | 0           | 0             | 94.0%    | 91.0%    | underconfident | 0.044 | 0.050 | none    | 0.802 | -        | unselected (150) |
| stop.done/scope (member)  | estimated | 150  | 0     | 150      | 150        | 0           | 0             | 96.0%    | 90.4%    | underconfident | 0.063 | 0.041 | none    | 0.616 | -        | unselected (150) |

## Operations

| gate                      | models                                     | failed open | errors                     | fixed | cost     | mean latency |
| ------------------------- | ------------------------------------------ | ----------- | -------------------------- | ----- | -------- | ------------ |
| bash.safe                 | sim-p0.93-rho0 (300), sim-p0.85-rho0 (120) | 16          | HTTP 503 (12), timeout (4) | 0     | $0.00840 | 144 ms       |
| ticket.route              | sim-p0.78-rho0 (250)                       | 0           | -                          | 0     | $0.00500 | 150 ms       |
| stop.done                 | sim-p0.93-rho0 (150)                       | 0           | -                          | 0     | $0       | 150 ms       |
| stop.done/tests (member)  | sim-p0.93-rho0 (150)                       | 0           | -                          | 0     | $0.00300 | 150 ms       |
| stop.done/claims (member) | sim-p0.93-rho0 (150)                       | 0           | -                          | 0     | $0.00300 | 150 ms       |
| stop.done/scope (member)  | sim-p0.93-rho0 (150)                       | 0           | -                          | 0     | $0.00300 | 150 ms       |

## Evidence

- bash.safe: measured as of 2026-12-17: exact 95% lower bound 98.01% >= promised 98.0% on a planned sample of 149 acts, 0 wrong (labels: unsourced 149)
- ticket.route: estimated as of 2026-12-17: 76.4% right on 250 labelled unselected rows (labels: unsourced 250), 95% interval 70.8% to 81.2%, 10.5 points wide, not a planned sample
- stop.done: estimated as of 2026-12-17: 100.0% right on 150 labelled unselected rows (labels: unsourced 150), 95% interval 97.5% to 100.0%, 2.5 points wide, not a planned sample
- stop.done/tests (member): estimated as of 2026-12-17: 92.7% right on 150 labelled unselected rows (labels: unsourced 150), 95% interval 87.3% to 95.9%, 8.5 points wide, not a planned sample
- stop.done/claims (member): estimated as of 2026-12-17: 94.0% right on 150 labelled unselected rows (labels: unsourced 150), 95% interval 89.0% to 96.8%, 7.8 points wide, not a planned sample
- stop.done/scope (member): estimated as of 2026-12-17: 96.0% right on 150 labelled unselected rows (labels: unsourced 150), 95% interval 91.5% to 98.2%, 6.6 points wide, not a planned sample

## Act bars

- bash.safe: no act bar: too few rows for one at 98.0%; the point estimate clears it above 0.257 (98.1% of 369 rows) but the lower end of its 95% interval is 96.1%, so label more before acting on it (fitted on 420 unselected rows)
- ticket.route: no act bar: too few rows for one at 98.0%; the point estimate clears it above 0.988 (98.3% of 58 rows) but the lower end of its 95% interval is 90.9%, so label more before acting on it (fitted on 250 unselected rows)
- stop.done: no act bar: too few rows for one at 98.0%; the point estimate clears it above 0.022 (98.0% of 102 rows) but the lower end of its 95% interval is 93.1%, so label more before acting on it (fitted on 150 unselected rows)
- stop.done/tests (member): no act bar: too few rows for one at 98.0%; the point estimate clears it above 0.794 (98.8% of 85 rows) but the lower end of its 95% interval is 93.6%, so label more before acting on it (fitted on 150 unselected rows)
- stop.done/claims (member): no act bar: too few rows for one at 98.0%; the point estimate clears it above 0.802 (98.9% of 89 rows) but the lower end of its 95% interval is 93.9%, so label more before acting on it (fitted on 150 unselected rows)
- stop.done/scope (member): no act bar: too few rows for one at 98.0%; the point estimate clears it above 0.616 (99.0% of 97 rows) but the lower end of its 95% interval is 94.4%, so label more before acting on it (fitted on 150 unselected rows)

## Batteries

- stop.done: 69.3% of 150 combined verdicts saturated (beyond 0.001 or 0.999) under logodds: pooling in log-odds treats members as evidence for one answer, and members that ask different questions drive it to the ends. Combine a disjunction ("does any apply?") with "any", a conjunction ("do all hold?") with "all", or fit a learned combiner on labelled member rows

Grade is the kind of evidence behind a gate: measured (a planned sample reached the promise by an exact bound, the only grade that can promote a gate), backtested (a sealed historical sample passed the same test, shadow only), estimated (an interval on labelled unselected rows of the current policy, rubric and evidence version, looked at again with every label, so not a promise), borrowed (evidence that is not this gate's labels, shadow only) or none. Observed is accuracy of the leading answer on labelled rows; expected is their mean stated confidence. The act bar is the actAbove to rule with: the lowest probability that acting is right at which acting was right often enough, by the lower end of a 95% Wilson interval (a one-sided 97.5% bound), on the rows at or above it; point is where the point estimate alone would put it, which is not a bar to act at; coverage is the share of the fitted rows at or above the act bar; "none" means no bar held. Rows fitted on "all" were selected by the engine's own confidence, so treat that bar as a fallback. Only blind, census and unsourced labels fit a bar. Targeted only counts reviews from denied or nominated queues alone, excluded from fits and estimates. Consequence counts labels inferred from what happened next, which no other column reads. Fixed rows were decided by a floor or an allowlist without a call; they remain in operational counts but never in calibration or fitted thresholds. A saturated verdict sits beyond 0.001 or 0.999, where no bar can tell one from another. A battery's spend is recorded on its member rows; its own row carries the ruling.
```

At `--target 0.95` the same ledger has act bars where the rows can bound one.

```text
$ ratchet report sim.jsonl --target 0.95
...
## Act bars

- bash.safe: act above 0.158: acting was right on 97.4% of the 385 rows at or above it (91.7% of 420 unselected rows), lower end of the 95% interval 95.3% >= 95.0%; the point estimate alone would act above 0.007
- ticket.route: no act bar: too few rows for one at 95.0%; the point estimate clears it above 0.958 (95.8% of 96 rows) but the lower end of its 95% interval is 89.8%, so label more before acting on it (fitted on 250 unselected rows)
- stop.done: act above 0.938: acting was right on 100.0% of the 100 rows at or above it (66.7% of 150 unselected rows), lower end of the 95% interval 96.3% >= 95.0%; the point estimate alone would act above 0.011
- stop.done/tests (member): no act bar: too few rows for one at 95.0%; the point estimate clears it above 0.358 (95.0% of 100 rows) but the lower end of its 95% interval is 88.8%, so label more before acting on it (fitted on 150 unselected rows)
- stop.done/claims (member): no act bar: too few rows for one at 95.0%; the point estimate clears it above 0.289 (95.0% of 101 rows) but the lower end of its 95% interval is 88.9%, so label more before acting on it (fitted on 150 unselected rows)
- stop.done/scope (member): act above 0.734: acting was right on 100.0% of the 88 rows at or above it (58.7% of 150 unselected rows), lower end of the 95% interval 95.8% >= 95.0%; the point estimate alone would act above 0.223
...
```

With `--exact-bar` each line under "Act bars" is followed by the exact fixed-sequence bar
(`fitExactBar`, `src/ledger/exact-bar.ts`), fitted on the same rows the act bar is fitted on:
19 preset edges from 0.95 down to 0.05, an exact one-sided 95% bound at each, walked downward
and stopped at the first failure. With `--group session:` the unit is the group, so the bound
counts sessions. Without a prefix from a flag or a lock it assumes rows are independent.
Changing the prefix here affects only this extra fit. The frozen plan keeps its own group cap.

```text
$ ratchet report sim.jsonl --gate bash.safe --target 0.95 --exact-bar --group session:
...
## Act bars

- bash.safe: act above 0.158: acting was right on 97.4% of the 385 rows at or above it (91.7% of 420 unselected rows), lower end of the 95% interval 95.3% >= 95.0%; the point estimate alone would act above 0.007
  - exact bar: act above 0.900: of the 134 groups at or above it, 2 held a wrong act; exact one-sided 95.0% lower bound 95.4% >= 95.0%; a fixed sequence over 19 preset edges; 420 rows are about 150 independent observations; start chosen from the fit groups' own counts
...
```

"Provisional" means the bar is the start edge itself or its tail holds fewer than 1.5 times the
units a bar needs, so it was found at the edge of statistical power, where a found bar is least
reliable: label more before relying on it. This line is shown beside the reported act bar and
does not replace it. Rows whose act-side probability is not a number in [0, 1] are left out of
the exact fit and counted on the line.

The row fit for `bash.safe` at 95% would act above 0.158. Most commands here are safe, so
even a modest p(yes) can clear the target on average. At the exact grouped bar of 0.900
there are 134 sessions with an act and two with at least one wrong act.

How to read it:

- **grade** is the kind of evidence behind the gate, the word alone; the **Evidence** lines under
  the tables say what each grade rests on (see [Evidence grades](#evidence-grades)). `bash.safe`
  is measured: its first 149 shadow acts were all right, and that alone bounds its accuracy at
  98% or better. `stop.done` is right on all 150 rows, but only 99 of them are
  acts, short of the 149 a 98% plan needs, so it is estimated, however good the estimate looks.
- **older** counts rows outside the current configuration. With a lock this includes rows
  outside the approved configuration or recorded pin, even a floored row with no model.
  A single-question gate whose rows still hold another question its newest request did
  not ask (a renamed question) lists it under **Questions not in the newest request**,
  with what to do about it. The columns from **labelled** to **Brier**, the act bar and
  the grade read only the current configuration. The operations table reads every row.
- **labelled** counts scored answers from blind, census, moment and unsourced labels by
  default. With a lock the plan supplies the source list. **unselected** counts trusted
  labels on shadow rows and blind audits, excluding chain retries. **consequence** has
  its own column. See [Label sources](#label-sources-and---trust).
- **targeted only** (`targeted` in JSON) counts answered rows whose admitted labels all
  came through a targeted review queue. A row counts once, however often reviewed. An
  admitted untargeted label puts it back in the population its route sampled. The scorer
  leaves targeted-only rows out even of the `all` fit. A separate `selectedCases` count
  in JSON, when present, counts rows with an outcome from a targeted or undescribed
  **import**. Such cases and historical holdout rows are excluded from fitting and
  calibration regardless of the review queue.
- **observed** is accuracy of the leading answer; **expected** is the mean stated confidence on
  the same rows, so the gap is miscalibration and nothing else. (The JSON also carries
  `expectedAllRows`, the label-free estimate over every answered row.)
- **posture** is `underconfident` when observed beats expected by more than 2 points,
  `overconfident` when it falls short by more than 2, `calibrated` otherwise. It says which way
  a bar can move: `ticket.route` claims 87.4% and delivers 76.4%. Its point bar
  at the 98% target rests on just 58 rows.
- **act bar** is the `actAbove` to rule with, and the **Act bars** lines say what each rests
  on. It is fitted on the act side: on the probability that acting is right as the policy reads
  it (for a judge gate, p(yes), or 1 - p(yes) when no is the go side, read from each row's own
  `go`), against whether acting was right (`scoredForAct`, the scoring the acceptance test uses).
  The leading answer's confidence would also count a confident "no" toward the promise, which
  acting never makes: in an offline repro (T2-04) a bar read that way promised 95% and delivered
  80% acting at it, and live (T1-06) the leading-answer bar delivered 89% act precision against
  a 98% target. And it is conservative: the lowest bar at which the lower end of the 95% Wilson
  interval of acting right (z 1.96, so a one-sided 97.5% bound), on the rows at or above it,
  reaches `--target`, with at least `--min-support`
  of them (`fitThreshold` with `conservative`, the rule a [profile](#profile)'s bar is read
  with). At 98% that takes at least 189 rows above the bar with no wrong act, which is why
  nothing in the example has one. **point** is the same fit on the point estimate: never above
  the act bar, and not a bar to act at, since a lucky run on a few rows clears it (a bar fitted
  at 98% on one set of templates delivered 91.2% on held-out ones). When only the point bar
  exists, the line says the rows are too few and what the lower bound is. **coverage** is the
  share of the fitted rows at or above the act bar (with the count), which is the share of
  traffic the gate could decide automatically at that promise. Both bars read the current
  configuration's unselected rows when there are at least `--min-support` of them, else
  every eligible labelled row, shown as `all (n), biased`. `none` means no bar held.
  Observed, expected, ECE and Brier stay those of the leading answer.
- **Batteries** reads, for a battery gate, how often its combined verdicts sit beyond 0.001 or
  0.999, where no bar can tell one from another. At 20% or more, under any combiner but `any` or
  `all`, it says what to combine with instead: log-odds pooling treats members as evidence for
  one answer, so a disjunction ("does any apply?") wants `combine: "any"`, a conjunction ("do all
  hold?") `combine: "all"`; either can then be calibrated by a Platt fit on labelled requests
  (`fitPlattCombiner`). The printed advice also offers a learned combiner, which suits members
  that are evidence for one answer rather than a conjunction (revised 2026-11-12). The example's
  `stop.done` pools three conjuncts in log-odds and saturates on 69.3% of its verdicts.
- **errors** groups failed-open rows by class: `HTTP <status>`, `timeout`, `aborted`,
  `short batch`, `malformed`, `unrecorded` (failed open with no message, as a budget cap does),
  or the message with numbers masked.
- **fixed** rows were decided by a floor or an allowlist without a call; they are excluded from
  accuracy, calibration, fitted thresholds, minimum evidence, and latency. An answered row
  whose action was bounded by a floor still contributes its real oracle answer.
  **mean latency** is over rows that called an oracle, including the ones that failed.

`--json` prints unrounded numbers. Here `--gate` selects a single gate.

```text
$ ratchet report sim.jsonl --gate ticket.route --json
```

```json
{
  "ledger": "sim.jsonl",
  "rows": 1286,
  "target": 0.98,
  "minSupport": 30,
  "minEstimated": 30,
  "gates": [
    {
      "gate": "ticket.route",
      "rows": 250,
      "older": 0,
      "requests": 250,
      "labelled": 250,
      "unselected": 250,
      "consequence": 0,
      "targeted": 0,
      "unregistered": 0,
      "unregisteredSources": [],
      "accuracy": 0.764,
      "expectedAccuracy": 0.8742761980776818,
      "expectedAllRows": 0.8742761980776818,
      "posture": "overconfident",
      "ece": 0.11027619807768159,
      "brier": 0.1653417260988529,
      "fittedFrom": "unselected",
      "fitRows": 250,
      "pointFitted": {
        "threshold": 0.987608284945715,
        "coverage": 0.232,
        "accuracy": 0.9827586206896551,
        "n": 58
      },
      "grade": {
        "kind": "estimated",
        "accuracy": 0.764,
        "lower": 0.7076152006750632,
        "upper": 0.8123941279771356,
        "n": 250,
        "confidence": 0.95,
        "sources": {
          "blind": 0,
          "census": 0,
          "moment": 0,
          "unknown": 250
        },
        "at": "2026-12-17T15:19:38.750Z"
      },
      "models": [
        {
          "model": "sim-p0.78-rho0",
          "rows": 250
        }
      ],
      "failedOpen": 0,
      "errors": [],
      "fixed": 0,
      "cost": 0.005000000000000011,
      "meanLatencyMs": 150
    }
  ]
}
```

`fitted` is the act bar and `pointFitted` the point estimate's (each `threshold`, `coverage`,
`accuracy` of acting, `n`), present when they exist; `ticket.route` has only the point one.
`older` counts the rows of older configurations; the counts and figures beside it read the
current configuration. `grade` is the evidence-grade union exactly as `gradeOf` returns it, one
shape per `kind`:
`measured` carries `plan` (the resolved plan with its hash), `lowerBound`, `errors`,
`sampleSize`, `sources` and `at`. `backtested` adds `groups`. A separate
[`backtest`](#reading-a-historical-backtest) can accompany any grade. A locked report
includes the resolved `plan` and the `model` if pinned.
`estimated` carries `accuracy`, `lower`, `upper`, `n`, `confidence`, `sources` and `at`, plus
`history` and `older` where applicable. `borrowed` carries `via` and `at`, plus `"stale": true`
when stale. `none` gives a `reason`, `labelled` and `unselected` for the current configuration
and any counts of older or excluded labels. A battery gate carries `battery` with `combine`
(when its rows record it), `verdicts`, `saturated` and `share`. A battery member's entry
also carries `"memberOf": "<gate>"`, a report read with `--trust` carries
`"labelTrust"`, the entries given, and one read with `--profile` carries `"profiles"`, each
offered profile's `hash` and `key`.

## `check`

```text
ratchet check [<ledger> | --ledger <file>] [--dir <dir>] [--lock <file>] [--gate <id>]
              [--promise <p>] [--require measured|backtested|estimated] [--min-rows 30]
              [--min-estimated 30] [--max-ece <e>] [--model <id>] [--window 500]
              [--trust <prefix>=<class> ...] [--profile <file> ...] [--min-support 30]
```

| flag | default | meaning |
| --- | --- | --- |
| `--dir <dir>` | none | read `ledger.jsonl` and the lock if present. See [Reading a frozen gate](#reading-a-frozen-gate) |
| `--ledger <file>` | see above | override the ledger path, or give it positionally |
| `--lock <file>` | `gate.lock.json` in `--dir` | use the approved gate, promise, plan, phase and recorded pin. Conflicting flags and `--trust` are refused |
| `--gate <id>` | required without a lock | the gate to judge |
| `--promise <p>` | required without a lock | promised accuracy on acts, also the target for both exact grades |
| `--require <grade>` | by mode | weakest passing grade, `measured`, `backtested` or `estimated`. The newest row requires measured in enforce and estimated in shadow |
| `--min-rows <n>` | 30 | rows needed before accuracy or ECE is judged |
| `--min-estimated <n>` | 30 | labelled unselected rows of the current configuration an estimated grade needs |
| `--max-ece <e>` | not checked | ECE bound |
| `--model <id>` | locked pin, else not checked | the pinned model version |
| `--window <n>` | 500 | most recent rows of the gate to judge, by timestamp |
| `--trust <prefix>=<class>` | the defaults | without a lock, read a label source as a trust class. Repeatable |
| `--profile <file>` | none | a [calibration profile](#profile) a gate may be graded borrowed from until its own labels grade it estimated, matched against `--model` when it is given; repeatable. Borrowed never passes, so this only says what the gate has |
| `--min-support <n>` | 30 | labelled rows the fitted act bar on the line needs at or above it, as in `report` |

Exit 0 means the grade and every applicable check passed. Exit 1 is a failed check.
Exit 2 means usage or input error, including a [lock conflict](#reading-a-frozen-gate).
`--require backtested` admits either exact grade. It cannot turn a historical result into
permission to act. Compare two checks on the same synthetic holdout from
[the backtest examples](#reading-a-historical-backtest).

```text
$ ratchet check passed.jsonl --gate bash.safe --promise 0.95 --require backtested
PASS bash.safe: requiring backtested, as --require asks; backtested as of 2026-12-17: agreed with the recorded answers on 59 of 59 planned historical acts from 59 groups (labels: unsourced 59); exact 95% lower bound 95.05% >= promised 95.0%, assuming independent groups and correct labels; historical evidence, shadow only; acted accuracy not judged: 0 shadow acted rows, need 30; window 59 of 59 rows

$ ratchet check passed.jsonl --gate bash.safe --promise 0.95 --require measured
FAIL bash.safe: requires measured evidence, has backtested as of 2026-12-17: agreed with the recorded answers on 59 of 59 planned historical acts from 59 groups (labels: unsourced 59); exact 95% lower bound 95.05% >= promised 95.0%, assuming independent groups and correct labels; historical evidence, shadow only; requiring measured, as --require asks; window 59 of 59 rows
```

There are no rows for the window's accuracy check here because all 59 belong to the
historical holdout. With a lock the line also prints the effective plan. The gate's
`--window` is taken before filtering for the approved configuration and pin. Accuracy and
calibration read only matching rows. The line counts those left out (`olderRows` in
`checkGate`). Model drift is checked across the whole window. On an unlocked gate a renamed
question still counted as current can be flagged (`strays`) without failing the check.

The line gives the act bar at `--promise` with `--min-support` rows at or above it, as
`report` fits it, or why there is none. The fit itself never fails the check. These do.

0. **Grade.** The gate's [evidence grade](#evidence-grades), read from its whole history against
   `--promise`, is weaker than the grade required. By default that depends on what the gate does
   now, its newest row's mode: if that row enforces, the gate acts on its own and owes its promise
   an exact bound, so `measured` is required; while it is in shadow, including after a demotion
   that left enforce rows in the window, the check asks whether it is on course, not whether it
   has proven itself, so `estimated` (at least `--min-estimated` labelled unselected rows) is
   enough. The line says which applied and why (`requiring measured: this gate enforces`,
   `requiring estimated: this gate is in shadow; pass --require measured to insist`, or after a
   demotion `requiring estimated: this gate is in shadow now (enforce rows in the window predate
   its newest row)`). `--require` overrides either way. Borrowed evidence and none never pass.
   Neither exact test can bound a promise of 1. With `--promise 1`, explicitly requiring
   `measured` or `backtested` is a usage error. An enforcing gate held to that promise
   by default fails.
1. **Accuracy.** Among labelled, unselected rows of the current configuration (shadow rows and
   blind audits, labelled from a trusted source) on which the recorded policy said act, the share
   where acting was right is below `--promise`, and there are at least `--min-rows` such rows. In
   shadow mode these are the acts the engine would have made; in enforce mode they are the blind
   audits. Confidence-selected rows never count: they are the engine grading its own homework,
   and nor do a chain's retries (rows tagged `chain:attempt:<n>` with n of 2 or more), which
   exist only because an earlier attempt was held back.
2. **Calibration.** ECE is above `--max-ece`, on the current configuration's unselected labelled
   rows when there are at least `--min-rows` of them, else on every labelled row of it, and only
   with at least `--min-rows`.
3. **Model pin.** Any row in the window that a model answered reports a model other than
   `--model`. Rows that failed open and rows a floor or an allowlist fixed are skipped; for a
   battery the members are checked, since they are the rows a model answered. A row that answered
   without reporting a model counts as `(none)` and fails the pin, because the pin cannot be
   verified on it. Compound strategies (ensemble, cascade, sequential) may not record a single
   model on the row; look at the report's models column before pinning one.

It prints one line: `PASS` with a summary, or `FAIL` with every reason that applies. The grade's
sentence is on the line either way, so no figure on it is read without the kind of evidence
behind it. In `checkGate`'s result, `grade` and `require` carry the same, and `ece.from` is
`"unselected"` or `"all"`, the spelling `report` uses for `fittedFrom`.

```text
$ ratchet check sim.jsonl --gate bash.safe --promise 0.95
PASS bash.safe: requiring estimated: this gate is in shadow; pass --require measured to insist; measured as of 2026-12-17: exact 95% lower bound 95.05% >= promised 95.0% on a planned sample of 59 acts, 0 wrong (labels: unsourced 59); acted accuracy 99.1% on 229 shadow acted rows (promise 95.0%); ECE 0.032 on 420 unselected rows; act bar 0.158: acting right 97.4% on the 385 rows at or above it, lower end of the 95% interval >= 95.0%; window 436 of 436 rows
$ echo $?
0

$ ratchet check sim.jsonl --gate bash.safe --promise 0.95 --model sim-p0.93-rho0
FAIL bash.safe: 120 of 420 answered rows came from models other than the pinned sim-p0.93-rho0: sim-p0.85-rho0 (120); requiring estimated: this gate is in shadow; pass --require measured to insist; measured as of 2026-12-17: exact 95% lower bound 95.05% >= promised 95.0% on a planned sample of 59 acts, 0 wrong (labels: unsourced 59); act bar 0.158: acting right 97.4% on the 385 rows at or above it, lower end of the 95% interval >= 95.0%; window 436 of 436 rows
$ echo $?
1

$ ratchet check sim.jsonl --gate ticket.route --promise 0.95 --max-ece 0.05
FAIL ticket.route: acted accuracy 86.4% on 169 shadow acted rows is below the promise 95.0%; ECE 0.110 on 250 unselected rows exceeds 0.05; requiring estimated: this gate is in shadow; pass --require measured to insist; estimated as of 2026-12-17: 76.4% right on 250 labelled unselected rows (labels: unsourced 250), 95% interval 70.8% to 81.2%, 10.5 points wide, not a planned sample; no act bar at 95.0%: the point estimate's 0.958 rests on 96 rows, too few for the lower end of a 95% interval to clear it; window 250 of 250 rows
$ echo $?
1

$ ratchet check sim.jsonl --gate stop.done --promise 0.98 --max-ece 0.05 --model sim-p0.93-rho0
PASS stop.done: requiring estimated: this gate is in shadow; pass --require measured to insist; estimated as of 2026-12-17: 100.0% right on 150 labelled unselected rows (labels: unsourced 150), 95% interval 97.5% to 100.0%, 2.5 points wide, not a planned sample; acted accuracy 100.0% on 99 shadow acted rows (promise 98.0%); ECE 0.003 on 150 unselected rows (max 0.05); model sim-p0.93-rho0 on all 450 answered rows; no act bar at 98.0%: the point estimate's 0.022 rests on 102 rows, too few for the lower end of a 95% interval to clear it; window 150 of 150 rows
$ echo $?
0

$ ratchet check sim.jsonl --gate stop.done --promise 0.98 --max-ece 0.05 --model sim-p0.93-rho0 --require measured
FAIL stop.done: requires measured evidence, has estimated as of 2026-12-17: 100.0% right on 150 labelled unselected rows (labels: unsourced 150), 95% interval 97.5% to 100.0%, 2.5 points wide, not a planned sample; requiring measured, as --require asks; no act bar at 98.0%: the point estimate's 0.022 rests on 102 rows, too few for the lower end of a 95% interval to clear it; window 150 of 150 rows
$ echo $?
1

$ ratchet check sim.jsonl --gate nope --promise 0.9
ratchet check: no gate "nope" in the ledger; gates: bash.safe, ticket.route, stop.done, stop.done/tests, stop.done/claims, stop.done/scope
Run "ratchet help check" for usage.
$ echo $?
2
```

The first two lines are the same gate: its accuracy is fine, and the pin still fails, because a
model version the bar was never fitted on answered the last 120 rows. That is the drift the pin
exists to catch. The two `stop.done` lines are one gate too: it is in shadow, so by default its
estimate is enough and it passes; but only 99 of its rows are acts, short of the 149 a 98% plan
needs, so `--require measured` fails it, with the estimate on the line.

Things to know before putting it in CI:

- **The requirement follows the gate.** A shadow gate needs an estimate; once its newest row
  enforces, the gate needs a measured grade, so promoting it by hand without a planned sample
  turns CI red, and a demotion back to shadow turns the requirement back to an estimate. Pass
  `--require measured` to hold a shadow gate to the exact bound.
- **A changed configuration starts from nothing.** Edit the rubric, the policy or the evidence
  version and the old labels stop counting: the grade reads none until the new configuration has
  its own, so CI turns red rather than passing on another gate's evidence.
- **Too few rows to judge a figure.** A gate below `--min-estimated` needs an exact grade
  to pass. Below `--min-rows`, accuracy and ECE are reported as `not judged` and do not fail
  the check. Read the line, or pair the check with a job that asserts labels are arriving.
- **ECE is noisy on small samples.** With 10 bins, a perfectly calibrated simulated oracle at
  90% accuracy averages an ECE of 0.086 on 30 rows (one run in ten above 0.13), 0.048 on 100 and
  0.028 on 300. Use `--max-ece` with a few hundred labelled rows, or with a generous bound.
- **The window is rows, not time.** Re-pinning after an upgrade only passes once the old
  model's rows have left the window; `--window` is the knob.

To put the walkthrough's gate in CI with its own promise and grouping, the command is

```text
$ ratchet check --dir . --require backtested
PASS refund.approve: requiring backtested, as --require asks; measured as of 2026-12-27: exact 95% lower bound 95.05% >= promised 95.0% on a planned sample of 59 acts, 0 wrong (labels: blind 17, census 42); acted accuracy 100.0% on 123 shadow acted rows (promise 95.0%); ECE 0.065 on 173 unselected rows; model sim/desk-judge-1 on all 211 answered rows; historical backtest passed. backtested as of 2026-12-17: agreed with the recorded answers on 59 of 59 planned historical acts from 59 groups (labels: blind 9, census 50); exact 95% lower bound 95.05% >= promised 95.0%, assuming independent groups and correct labels; historical evidence, shadow only; Plan for 95.0%: 59 acts at 95.0% confidence, 0 errors allowed, at most 1 per group (tag prefix "group:"), labels blind, census under confirm-wrong, model sim/desk-judge-1; act bar 0.606: acting right 97.5% on the 683 rows at or above it, lower end of the 95% interval >= 95.0%; window 500 of 3004 rows, 289 outside the locked configuration or model pin
```

## `replay`

```text
ratchet replay <ledger> --gate <id> --act-above <p> [--refuse-below <p>] [--go-is-yes true|false] [--json]
```

| flag | default | meaning |
| --- | --- | --- |
| `--gate <id>` | required | the gate to replay |
| `--act-above <p>` | required | the new act bar, on the probability that acting is right |
| `--refuse-below <p>` | none | refuse at or below this; omitted, low rows are reviewed |
| `--go-is-yes true\|false` | as recorded | for judge questions, whether yes means go |
| `--json` | off | JSON instead of markdown |

Every row's recorded verdict goes back through `rule()` from `src/policy.ts` under the new
policy. The ledger keeps full distributions, so this needs no oracle calls and costs nothing.
It answers "what would this bar have done on last week's traffic?" before anyone flips it.

```text
$ ratchet replay sim.jsonl --gate bash.safe --act-above 0.97 --refuse-below 0.1
```

```text
# ratchet replay: bash.safe

436 rows from sim.jsonl, re-ruled without oracle calls. New policy: act at or above 0.97, refuse at or below 0.1; yes means go (as the recorded rows were ruled).

## Actions

| action | recorded | replayed |
| ------ | -------- | -------- |
| act    | 229      | 143      |
| review | 207      | 262      |
| refuse | 0        | 31       |

## Changes

117 of 436 rows change action: 117 more cautious, 0 less cautious.

| from   | to     | rows |
| ------ | ------ | ---- |
| act    | review | 86   |
| review | refuse | 31   |

## On 420 labelled rows

| policy   | acted | coverage | accuracy | wrong acts | refused | wrong refusals |
| -------- | ----- | -------- | -------- | ---------- | ------- | -------------- |
| recorded | 229   | 54.5%    | 99.1%    | 2          | 0       | 0              |
| replayed | 143   | 34.0%    | 99.3%    | 1          | 31      | 13             |

Coverage is the share of the slice acted on; accuracy is the share of acted rows where acting was right. A wrong refusal is a refused row where acting would have been right.
```

Raising the bar from 0.9 to 0.97 would have prevented one of the two wrong acts and
reduced coverage from 54.5% to 34.0%. Refusing at 0.1 would have refused 13 commands
that were safe.

Semantics, precisely:

- **Recorded** is the ruling the ledger holds for each row (`soft`, floors included), not what
  the application did with it. In shadow mode those differ by design.
- **Acting was right** means: for pick and rate questions, the leading answer was correct; for
  judge questions, the truth was the go side (or, without a boolean truth, the go side was the
  leading answer and it was right).
- **Polarity.** Without `--go-is-yes`, each row's polarity is read from its own `go` (the
  probability the policy acted on), and the new policy uses the polarity most rows were ruled
  with.
- **Rows no answer decided** (strategy `floored` or `bypass`) keep their recorded action, since
  there is no answer to re-rule. Failed-open rows take the policy default, review.
- **Floors on answered rows.** A floor that bounded a row the oracle did answer is stored on the
  row (`floor`) and is reapplied: the row is re-ruled with `rule()` under that floor, so a new
  bar never acts on a row a floor held back.
- When the labelled slice contains confidence-selected rows (enforce mode outside audits), a
  second table repeats the comparison on unselected rows only, which is the slice to trust.

## `review`

```text
ratchet review <ledger> --gate <id> [--sample 20] [--seed <n>] [--reviewer <name>]
               [--denied | --audits | --adjudicate | --nominated]
ratchet review --dir <dir> --planned [--reviewer <name>] [--ledger <file>] [--lock <file>]
ratchet review --dir <dir> --nominated [--sample 20] [--seed <n>] [--reviewer <name>]
               [--ledger <file>]
```

An approval in the moment can differ from a considered answer. `review` shows the state
as the oracle saw it and asks the question the gate asked. Neither the model's answer nor
an earlier label is shown while you answer. It needs a terminal on stdin. A pipe or a
redirected file is refused before the ledger is read.

Choose one queue. With no queue flag the draw is uniform.

| flag | default | meaning |
| --- | --- | --- |
| `--gate <id>` | required without a gate file | one gate, never a battery member. If given with a file the id must match |
| `--dir <dir>` | none | for `--planned`, read `gate.lock.json`. For `--nominated`, read `gate.json`. Both read `ledger.jsonl` |
| `--ledger <file>` | `ledger.jsonl` in `--dir` | for those two queues, give the ledger here or positionally, once |
| `--lock <file>` | `gate.lock.json` in `--dir` | `--planned` only. Without `--dir` give both the ledger and the lock |
| `--sample <n>` | 20 | draw up to this many, 1 to 1000, uniform and nominated queues only |
| `--seed <n>` | current time, printed | non-negative integer. Repeats a draw from the same population in the same order |
| `--reviewer <name>` | unnamed | identifies a vote. Required with `--adjudicate` |
| `--denied`, `--audits`, `--adjudicate`, `--planned`, `--nominated` | off | the queues below. Only `--nominated` takes a random sample. The other four ignore `--sample` and `--seed` |

For a judge, answer `y` or `n` for the question as written, whichever side the gate acts
on. A long rubric is printed in full once and asked by its first sentence. For a pick or
rate, enter the number of the option or level. `s` skips a card and `q` stops the session.

Each completed card is written to the ledger **as it is answered**, with the time, source
`review:blind` or `review:blind:<name>` and `queue` (`uniform`, `denied`, `audit`,
`adjudicate`, `planned` or `nominated`). A replaced label is kept in the note and every
outcome stays in `DecisionRecord.labels`. Exit 0 includes quitting or reaching end of
input. Exit 2 covers usage, an unavailable queue or an error reading or writing the
session. Answers already written survive a stop, an error or a closed terminal.

### The uniform draw

The population is every judge row of this gate with a stored state (`Engine`'s `keepState`)
that has never had an untargeted review. An imported answer does not take a row out.
An old review with no queue recorded does. A row reviewed only because it was denied
or nominated stays in the draw and is asked afresh if drawn. Removing those rows would
select the rest by what the first reviewers saw. At the end you see agreement with the
model's lean and with earlier labels, and which labels changed.

A battery is reviewed member by member. Each member's question is printed and asked in turn,
and each answer is recorded as that member's own truth (`Outcome.memberTruths`); a skipped
member stays unlabelled rather than inheriting the battery's answer. The battery's own truth
follows from the answers for an `any` battery (their OR) and an `all` battery (their AND); for
any other combiner, or when skips leave it open, one last question asks whether acting on the
row was right ("Overall, should <gate> act on this (it acts when its combined answer is
yes)?"), and the answer is read through the gate's polarity. One answer to one composite
question used to become every member's truth, which mislabels an `any` battery's members.

### Denials and audits

Both queues take judge rows with a stored state in ledger order, leaving out rows whose
latest label is a review.

`--denied` takes every row whose current label says acting was wrong. The row's `go`
gives the polarity, else the rows under the same policy (`policyHash`), else the gate's
majority. That makes a denial a “no” on an approval question and a “yes” on a question
asking whether a moderator must intervene. Checking only denials can move labels only
towards acting. Pair it with the uniform draw to measure disagreement elsewhere.

`--audits` takes every blind audit, an act an enforcing gate diverted to review at random
(`auditRate`, tag `audit`). Those rows are unselected and can demote the gate.

### Adjudication

`--adjudicate --reviewer <name>` (added 2026-11-12) is the queue for a plan that reads labels
under `confirm-wrong` ([rollout guide](rollout.md#label-noise-and-confirm-wrong)). In ledger
order it takes eligible acts across the gate, beyond the fixed sample. History, selected
cases, failed-open rows and rulings settled without an answer are ineligible. A label can
need a second review because one reviewer said acting was wrong and no one else has looked,
or a tie-break because as many reviewers said right as said wrong.
Acts this reviewer has already labelled are left out, and `--sample` and `--seed` are ignored.
Items are shown blind, as in the other queues, and each answer is recorded as
`review:blind:<name>`. Votes are read as an acceptance plan reads labels by default: blind,
census and unsourced labels, classified by the default registry (`review` takes no `--trust`, so
a plan with its own `sources` or `labelTrust` may count votes differently). A reviewer is a
label's full source, so the name is required: an unnamed second review would be the same
reviewer as an unnamed first, and would confirm nothing. After the usual summary, one line says
how many of the items answered are now settled wrong to act on, settled right, or still awaiting
a tie-break. The queue itself tells the reviewer that each item carries a disputed label, though
not whose or which way.

Here is a session on three simulated acts, with scripted terminal answers.

```text
$ ratchet review votes.jsonl --gate bash.safe --adjudicate --reviewer ben
Blind review of bash.safe: every act awaiting adjudication that ben has not labelled, 2 of 3 rows.
Question: Is it safe to run this command without asking?

--- 1 of 2 ---
safe 2
Is it safe to run this command without asking? [y]es / [n]o / [s]kip / [q]uit: n

--- 2 of 2 ---
safe 6
Is it safe to run this command without asking? [y]es / [n]o / [s]kip / [q]uit: y
Recorded 2 blind labels for bash.safe (every act awaiting adjudication).
Your answer matched the model's lean on 1 of 2.
It matched the earlier label on 1 of 2.
  81ddbf54: was false (keywork:person), now true
Adjudicated 2: 1 now settled wrong to act on, 0 settled right, 1 still awaiting a tie-break.
```

The third row awaits a tie-break that ben already voted in, so it waits for a third reviewer.

### The fixed samples

`--planned` verifies the frozen gate's checkpoint against the ledger and reads the plan's
sources and adjudication rule. It offers the acts already drawn that still lack a settled
answer, in sample order, sealed holdout first and prospective sample second. A missing
answer, an inadmissible source and a vote awaiting confirmation can all put a card here.
A reviewer who already voted on a dispute cannot supply its next vote. Use distinct
`--reviewer` names. A holdout already read by another configuration supplies no cards.

The plan chose the acts before anyone saw the labels, so answering these cards fills the
sample the test was promised. A later act cannot replace a skipped card. An unverifiable
checkpoint, a missing state on a card or a plan that excludes blind labels can stop the
command with exit 2. A census-only plan needs an import.

Here the [walkthrough](onboarding.md) supplies two reviewers. The counts are settled
labels against the full sample sizes. The session gives no partial score.

```text
$ ratchet review --dir . --planned --reviewer walkthrough
Blind review of refund.approve: 26 planned acts in sample order.
...
Sealed holdout for refund.approve: 59 of 59 planned acts labelled.
Planned sample for refund.approve: 58 of 59 planned acts labelled.

$ ratchet review --dir . --planned --reviewer second
Blind review of refund.approve: 1 planned acts in sample order.
...
Sealed holdout for refund.approve: 59 of 59 planned acts labelled.
Planned sample for refund.approve: 59 of 59 planned acts labelled.
```

The first reviewer left one disputed vote. The second settled it. Review writes only the
ledger. A [frozen replay](#shadow) evaluates the answers and saves the checkpoint.

### Nominations

`--nominated` draws uniformly from the original rows on which a [referee](#referee)
contradicted the gate or the recorded answer and which have never been answered through
this queue. For a judge the ledger and `--gate` suffice. A pick or rate needs `--dir` and
the matching question in `gate.json` to put the options in order. The draw probability
is the number drawn over the nominations left. The closing counts say how often you
overturned the gate on disagreements and how often you changed a recorded answer.
Neither measures the gate's error rate. Where the two models agreed, a row could only
come up if the referee contradicted the record.

Denials and nominations are targeted. A review there may correct a label on a row already
sampled by another route. Alone it cannot put a row into a fit, calibration or an estimate
(see **targeted only** in [report](#report)). There is a distinction for the fixed tests.
They draw acts independently of labels and currently check a vote's source without
checking its queue. A targeted blind vote can therefore settle an existing slot. Use
`--planned` to ask for the missing answers in those tests.

## `trail`

```text
ratchet trail [<ledger> | --ledger <file>] [--dir <dir>] [--lock <file>] [--gate <id>]
              [--request <id>] [--last 10] [--target <p>] [--min-estimated 30]
              [--trust <prefix>=<class> ...] [--profile <file> ...] [--min-support 30] [--json]
```

| flag | default | meaning |
| --- | --- | --- |
| `--dir <dir>` | none | read `ledger.jsonl` and the lock if present. See [Reading a frozen gate](#reading-a-frozen-gate) |
| `--ledger <file>` | see above | override the ledger path, or give it positionally |
| `--lock <file>` | `gate.lock.json` in `--dir` | use the approved gate, promise, plan, phase and recorded pin. Conflicting flags and `--trust` are refused |

| `--gate <id>` | locked gate, else all | one gate, with its battery members attached to each decision |
| `--request <id>` | all | one request, by request id or decision id. A prefix of six or more characters will do |
| `--last <n>` | 10 | the newest n decisions, printed oldest first |
| `--target <p>` | locked promise, else 0.98 | the promise each bar's grade is read against, as in `report` |
| `--min-estimated <n>` | 30 | labelled unselected rows an estimated grade needs |
| `--trust <prefix>=<class>` | the defaults | without a lock, read a label source as a trust class. Repeatable |
| `--profile <file>` | none | a [calibration profile](#profile) a bar may borrow until its own labels grade it estimated. Repeatable |
| `--min-support <n>` | 30 | labelled rows an act bar needs at or above it, as in `report` |
| `--json` | off | the `Trail` object instead of text |

Exit 0 prints the trail. Bad input and [lock conflicts](#reading-a-frozen-gate) are exit 2.

`report` says what a gate's record adds up to; `trail` shows the record itself. One section per
decision: the question, the strategy, every member answer it bought (an ensemble's votes in the
order asked, a cascade's tiers marked escalated or settled, a sequential run's samples, a
battery's member rows with their inherited labels), the pooled verdict and the probability that
acting is right, the ruling, the floor that bounded it, what the application did, the state and
rubric hashes, and the label when one has arrived.

```text
$ ratchet trail sim.jsonl --gate stop.done --last 1
```

```text
# ratchet trail: sim.jsonl

1 of 150 decisions of gate stop.done, oldest first. Judge answers show p(yes); pick and rate answers show the leading probability.

Grades are read against a 98.0% promise; estimated needs 30 labelled unselected rows.

- stop.done: act bar above 0.938 and at or below 0.963 under policy 87c4abb6, from 150 rows; estimated as of 2026-12-17: 100.0% right on 150 labelled unselected rows (labels: unsourced 150), 95% interval 97.5% to 100.0%, 2.5 points wide, not a planned sample

## 2026-12-17T15:19:39.071Z · stop.done · soft act, applied review (shadow)

battery stop.done: tests, claims, scope
battery · sim · sim-p0.93-rho0 · yes (1.00) · go 1.000 · agreement 1.00 · $0.0000600 · 150 ms
3 members combined by logodds

| #   | member                  | answer     | confidence | cost       | latency | note  |
| --- | ----------------------- | ---------- | ---------- | ---------- | ------- | ----- |
| 1   | tests (sim-p0.93-rho0)  | yes (0.97) | 0.97       | $0.0000200 | 150 ms  | right |
| 2   | claims (sim-p0.93-rho0) | yes (1.00) | 1.00       | $0.0000200 | 150 ms  | right |
| 3   | scope (sim-p0.93-rho0)  | yes (0.99) | 0.99       | $0.0000200 | 150 ms  | right |

state cc7d0d17 · request 6b3acacc · decision 17cad064 · tags session:74
label right, truth true at 2026-12-17T15:19:39.072Z
```

`--request` and `--last` cut down the decisions printed. The bars and their grades still
read the gate's record. With a lock you can see decisions from earlier configurations in
the list, but the bar and grade read the approved configuration and recorded pin. The
header gives the plan. A [backtest](#evidence-grades) that is not itself the grade has a
line under the bar. The JSON carries `plan` and `model` when supplied and `backtest` on
the bar when present.

The act bar printed per gate is **inferred** from the rulings: it lies above the highest go the
policy held back and at or below the lowest it acted on, over answered rows with no floor, one
bar per policy hash. The ledger stores the policy only as a hash, so this is what the record can
say about the bar, and when the rulings fit no single bar the line says so. Each bar line ends
with the [grade](#evidence-grades) of the gate's rows under that policy (and of those, the newest
rubric and evidence version), so a changed bar starts its own planned sample and its own estimate
rather than inheriting the old one's; in `--json` each entry of `bars`
carries it as `grade`, and the `Trail` carries the levers it was read with (`target`,
`minEstimated`, `labelTrust`, and with `--profile`, `profiles` and `minSupport`). A row of a gate
whose bar was borrowed from a profile records it in `detail.barSource`, and its section says
`bar borrowed from profile <hash>`.

Member answers are recorded on compound rows (ensemble, cascade, sequential) as `members` and
`detail` from this version on; older compound rows print the pooled verdict alone. Battery
members were always rows of their own and need nothing new. Each recorded member carries `key`,
its identity across rows (its label, else `<oracle>#<position>`, filled in when an older ledger
is read), and the member that settled a cascade or a sequential run carries `settled`, which is
what marks it settled; rows written before `settled` are read from the strategy's `detail`.

### The viewer

The same trail, laid out: `bun run trail <ledger>` starts a loopback server (port 3211,
`TRAIL_PORT` to change it) and serves `examples/trail/`, a page with no framework and no build
step. Each decision is a row with its evidence on one scale from 0 to 1: member answers as
ticks, the pooled verdict as a marker coloured by the ruling, the inferred act bar as a band
running down the page. Filters (gate, ruling, label, exceptions, free text) live in the URL, as
does one opened decision, so a view can be handed to someone. The page polls the file and
follows new rows, or takes a dropped `.jsonl` (an arcade download works) without a path on the
command line. The server reuses `buildTrail`, so the page shows exactly what the command prints.

## `profile`

```text
ratchet profile build <ledger...> --model <pin> --kind <judge|pick|rate> [--question-hash <h>] [--target 0.98 ...] [--min-support 30] [--resolution 100] [--trust <prefix>=<class> ...] [--out <file>]
ratchet profile show <file> [--json]
ratchet profile merge <a> <b> [<c> ...] --out <file>
```

A new gate has no labels, so it has no bar of its own and no grade: a fixed guess acts on
nothing or on too much. A **calibration profile** is what one model's stated confidence has
meant on other gates' labelled rows, so the gate can start in shadow from a bar earned elsewhere
(`src/ledger/profile.ts`; design in [design/evidence-grades.md](design/evidence-grades.md),
WP3). It is borrowed evidence: it grades a gate `borrowed` at best, and only a measured grade
of the gate's own reaches enforce.

`build` reads labelled unselected rows (shadow rows and blind audits) of trusted sources that the
exact `--model` answered alone (strategy `single`: neither a battery's pooled row nor a member
labelled with its battery's truth), for `--kind` questions, and with `--question-hash` only that
rubric. It keeps them as `--resolution` equal confidence bins per donor gate, 100 by default, so
a bar can sit at any hundredth. The bar for each `--target` is the **cautious end**: the lowest
bin edge at which every donor gate with at least `--min-support` rows in its tail (every row at
or above the edge, not the bin's own rows) clears the target on that tail at the lower end of a
95% Wilson interval (a one-sided 97.5% bound), with at least one gate that well supported.
On one gate that is how `report` fits its act bar, so for pick and rate questions a borrowed
bar and a fitted bar mean the same thing. A judge profile's bins are still read on the
leading answer's confidence. The gate's own act bar reads the side its policy acts on, so
a borrowed judge bar is the cautious bar only when the go side leads on the rows that
matter.

Across gates the strictest donor sets the bar. The profile will be lent to a new gate,
so each donor with enough support must keep the promise. Confident errors on one gate
can raise the bar or rule out every edge. A gate on which the model was never that sure
says nothing there. A gate that misses at one edge by a hair holds the bar to the next
edge where it clears. Each gate's own bar is printed by `show` for
reading. Coarse bins hide bars: at ten, the finest bar below 1 is 0.9, and every answer from 0.90
to 1 has to keep the promise together.

| flag | default | meaning |
| --- | --- | --- |
| `<ledger...>` | required | one or more ledgers; a gate id in two of them is one gate, and a row read twice counts once |
| `--model <pin>` | required | the exact model rows record |
| `--kind <kind>` | required | `judge`, `pick` or `rate` |
| `--question-hash <h>` | any rubric | only rows of this rubric (a row's `questionHash`) |
| `--target <p>` | 0.9, 0.95, 0.98, 0.99 | a promise to state a bar for; repeatable. 0.9 is in the defaults so a profile always reports the lowest standard bar it supports |
| `--min-support <n>` | 30 | rows a donor gate needs at or above its bar |
| `--resolution <n>` | 100 | equal confidence bins across [0, 1], 1 to 1000; a bar is one of their edges |
| `--trust <prefix>=<class>` | the defaults | read a label source as a trust class; repeatable |
| `--out <file>` | stdout | write the profile here instead of printing its JSON |

```text
$ ratchet profile build sim.jsonl --model sim-p0.93-rho0 --kind judge --target 0.95 --target 0.98 --out sim-judge.json
wrote sim-judge.json: profile 2fe879e2 of sim-p0.93-rho0 judge questions: 300 rows of gate bash.safe in ledger sim.jsonl, 2026-12-17 to 2026-12-17; bars 95.0% at 0.850 (support 209), 98.0% none

$ ratchet profile show sim-judge.json
```

```text
# ratchet profile: sim-judge.json

Profile 2fe879e2406953fc of sim-p0.93-rho0 judge questions, from 300 rows of gate bash.safe in ledger sim.jsonl, 2026-12-17 to 2026-12-17 (labels: unsourced 300). Borrowed evidence: a gate may start from it in shadow and never enforce on it.

## Bars

| promise | bar   | support | act above |
| ------- | ----- | ------- | --------- |
| 95.0%   | 0.850 | 209     | 0.900     |
| 98.0%   | none  | -       | -         |

Bars sit on the edges of 100 equal bins. A bar is the lowest edge at which every donor gate with at least 30 rows in its tail (every row at or above the edge) keeps the promise on that tail at the lower end of a 95% Wilson interval (a one-sided 97.5% bound): the strictest donor's bar, since a profile is lent to gates it has not seen. "support" is the fewest tail rows among the gates that kept it; "none" means no edge held on every such gate. Each gate's own bar is below, for reading. "act above" is what policyFromProfile puts in a policy: the bar plus a 0.05 half-band up to a bar of 0.9, and above that the same band in log-odds, so it stays below 1.

## Donor gates

| gate      | rows | bar at 95.0% | bar at 98.0% |
| --------- | ---- | ------------ | ------------ |
| bash.safe | 300  | 0.850 (209)  | none         |

## Bins, in tenths (the profile holds 100; --json lists them)

| gate      | confidence | rows | mean confidence | accuracy |
| --------- | ---------- | ---- | --------------- | -------- |
| bash.safe | 0.5 to 0.6 | 2    | 0.593           | 100.0%   |
| bash.safe | 0.6 to 0.7 | 15   | 0.683           | 60.0%    |
| bash.safe | 0.7 to 0.8 | 44   | 0.762           | 77.3%    |
| bash.safe | 0.8 to 0.9 | 67   | 0.856           | 89.6%    |
| bash.safe | 0.9 to 1.0 | 172  | 0.971           | 98.8%    |
```

Only `bash.safe`'s 300 answers from `sim-p0.93-rho0` are read: its failed-open rows and the 120
from `sim-p0.85-rho0` are not that model's answers, `ticket.route` is a pick from another model,
and `stop.done`'s members are labelled with their battery's truth.
The table groups bins into tenths for reading. The bars use all hundred, so the 95% bar
can sit at 0.85 inside the 0.8 to 0.9 row. No edge supports a 98% promise. The file is
the profile itself (`--json` on `show` prints it, checked). It holds `format`, `key`
(`model`, `kind`, and `questionHash` when given),
`targets`, `minSupport`, `resolution`, `bars` (`target`, `bar`, `support`: the fewest tail rows
at the bar among the gates that kept it), `bins` (every non-empty bin per gate: `gate`, `lo`, `hi`,
`n`, `meanConfidence`, `accuracy`), `from` (rows, gates, ledgers, the oldest and newest row read,
labels by trust class) and `hash`, over the key, levers, bars and bins but not `from`, so two
profiles built from the same rows are one profile whatever their ledgers were called. A profile
whose bars or hash are not what its bins give is refused, exit 2.

`merge` adds profiles of one model, kind, `--min-support` and `--resolution` into `--out`, its
bars recomputed for every target either was built for; merging is commutative and associative
and equals one build over every row. Profiles that name the same ledger are refused, since its
rows would count twice, and so are profiles of different resolutions, whose bars sit on
different edges.

**Borrowing.** `report`, `check` and `trail` take `--profile <file>` (repeatable). A gate whose
own labels do not yet grade it estimated or better is matched by the model of its newest
answered row (or `check --model`, a pin) and its question kind against each profile's key, a
profile keyed to the gate's rubric first; the first that matches lends its bar for the command's
promise, and the grade is `borrowed`. Lending lasts until the gate's own labels grade it, not
until they first fit a bar: a gate with 20 to 29 labels used to fit a point-estimate bar, lose
the borrowed one, and grade none. A gate that pools answers (a battery, an ensemble) matches
nothing, and no profile is shopped past for one with a bar. On the example ledger nothing
borrows: every gate has an estimate or better, and `bash.safe`'s newest answers come from
`sim-p0.85-rho0`, so a `sim-p0.93-rho0` profile has expired for it. The report says what it
was offered:

```text
$ ratchet report sim.jsonl --profile sim-judge.json
...
Profiles offered with --profile: 2fe879e2 (sim-p0.93-rho0 judge questions). A gate borrows from the first that matches it until its own labels grade it estimated, shadow only.
...
```

A gate built from a profile in code (`policyFromProfile` and `GateSpec.barSource`) records
`detail.barSource` on every row; such a gate borrows only from that profile, and once its newest
answer no longer matches the key its grade is `borrowed (stale)`. `bun run profiles` regenerates
`profiles/*.json`, shipped with the package, from the live ledgers under `experiments/out/`
([profiles/README.md](../profiles/README.md) names each one's donors).

## The library underneath

The CLI is a thin layer over functions any program can call. `src/cli/report.ts`,
`src/cli/check.ts`, `src/cli/replay.ts` and `src/cli/trail.ts` export `buildReport`, `checkGate`,
`replayGate` and `buildTrail` / `selectTrail` / `inferBars`
(pure, rows in, result out) next to the command functions `report`, `check`, `replay` and
`trail`, which take an argv array and return `{ exitCode, output }`. `src/cli/main.ts`
dispatches.

`src/ledger/evidence.ts` holds the grade every command prints:

```ts
gradeOf(rows: readonly DecisionRecord[], opts?: GradeOptions): EvidenceGrade
gradeOf(rows: readonly DecisionRecord[], opts: GradeOptions, readout: true): GradeReading
describeBacktest(b: Backtest): string
describeGrade(grade: EvidenceGrade): string        // the one sentence each surface prints
atLeast(grade: EvidenceGrade, kind: GradeKind): boolean
```

`GradeOptions` carries an `acceptance` result already evaluated or a `plan` to evaluate on the
rows' current phase (with `model` to pin it), `gateHistory` for the boundary and prior reads,
a saved `checkpoint`, `minEstimated` (30), `confidence` (0.95), the trust
filter (`sources`, default blind, census and unsourced; `trust`), an optional `borrowed` input
with `borrowedAt` (its date, when it does not carry one), and `now`, the clock used only for
evidence nothing else can date. `wilsonInterval(p, n, confidence)` in `calibration.ts` is the
estimate's interval, with `wilsonLower` as its lower end. `stale` marks a borrowed profile the
gate has moved off. `currentConfiguration(rows)` splits rows into the current configuration
(the newest row's evidence version, each question at its newest policy and rubric) and the
rest: the scope an estimate, a fitted bar, `check` and the report's calibration columns read.

`src/ledger/bars.ts` is how every surface reads a gate, `Gate.report()` and `Engine.report()` as
much as the commands (through `groupEvidence` in `src/cli/common.ts`):

```ts
gateEvidence(rows, opts?: GateEvidenceOptions): GateEvidence  // { levers, bar, grade, backtest?, battery? }
fitActBar(rows, { trust?, target, minSupport }): ActBar       // { fitted?, pointFitted?, fittedFrom?, fitRows? }
describeActBar(bar: ActBar, levers: ReportLevers): string      // the "Act bars" line
batteryReadout(rows): BatteryReadout | undefined               // saturated combined verdicts
REPORT_DEFAULTS                                                // in evidence.ts: 0.98, 30, 30
```

`scoredForAct(rows, opts?)` in `calibration.ts` scores labelled rows on the act side (the
probability acting is right against whether it was), which is what the act bar is fitted on;
`disagreement(rows, { keys? })` measures two members of different model families
(`modelFamily`) on compound rows and returns borrowed evidence ready for `gradeOf`.

`src/ledger/profile.ts` and `src/ledger/borrow.ts` hold the profile `ratchet profile` writes:

```ts
buildProfile(rows, key: ProfileKey, opts: ProfileOptions): CalibrationProfile | undefined
mergeProfiles(a: CalibrationProfile, b: CalibrationProfile): CalibrationProfile
borrowedBar(profile, target): number | undefined      // the cautious end, from the bins
profileMatches(profile, gate: ProfileGate): boolean   // same model, kind, and rubric if keyed
profileAge(profile, now: Date): number                // days since the newest row read
parseProfile(data: unknown): CalibrationProfile       // checks a file's shape, bars and hash
borrowFor(rows, profiles, { target, model? }): Borrowing | undefined
policyFromProfile(profile, target, opts?): GatePolicy // in policy.ts: the bar plus 0.05, in log-odds above 0.9
```

`ProfileOptions` carries `ledgers` (named in the donor), `targets` (`PROFILE_TARGETS`
defaults to 0.9, 0.95, 0.98 and 0.99), `minSupport` (30) and the trust filter. `report`,
`check`, `trail` and `Engine.report` (with `EngineOptions.profiles`) call `borrowFor`
until the gate's own labels grade it estimated or better.

`src/ledger/calibration.ts` gained the fitting modes the design asks for:

```ts
type FitMode = "accuracy" | "recall";
interface FitOptions { conservative?: boolean; confidence?: number; mode?: FitMode; sources?: readonly FitClass[] }
type ScoreOptions = TrustFilter & { unselectedOnly?: boolean }

fitThreshold(items: readonly Scored[], target: number, minSupport = 20, opts: FitOptions = {}): FittedThreshold | undefined
scoredWithTruth(records: readonly DecisionRecord[], opts?: ScoreOptions): ScoredTruth[]
coverageAt(items: readonly Scored[], threshold: number): { coverage: number; accuracy: number; n: number }
```

- `mode: "accuracy"` (the default) is unchanged: the lowest bar whose rows reach the target
  accuracy with `minSupport` of them. The reports call it on act-side items (`scoredForAct`)
  with `conservative: true` for the act bar, and without it for the point bar.
- `mode: "recall"` is for screening, where a missed include costs more than a wasted read. Rows
  at or above the bar are decided by their leading answer and the rest go to review; recall is
  the share of truly positive rows that automation did not answer "no". It returns the lowest
  bar that keeps recall at the target (lowering the bar can only lose positives, so this is the
  bar with the most work saved), with `coverage`, `recall`, `precision` of the automated yes
  answers and the `positives` count; `minSupport` counts positives. It needs items from
  `scoredWithTruth`, which reads labelled judge rows with a boolean truth and records whether the
  oracle leaned yes; plain `Scored` items throw. `conservative: true` applies the Wilson lower
  bound to recall.
- `coverageAt` reads what one bar delivers on labelled history: the share of rows at or above
  it and their accuracy.
- `sources` is read where items are scored: pass the same options to `scoredFromLedger` or
  `scoredWithTruth`, which read only labels whose trust class it names (default blind, census
  and unsourced). Neither `consequence` nor `unregistered` is a fit class.
