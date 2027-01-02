# Onboarding a decision from decisions already made

A gate earns the right to act from its own record. The slow way to build that record is to wire
the gate into an application and label what it sees, one row at a time. Most teams already hold
a faster one: an export of decisions people have made, each with what was known at the time and
what was decided. This guide takes such an export to a gate that may act, with no application
code until the last step. The design and the reasoning are in
[design/cases.md](design/cases.md); every command here has a section in [cli.md](cli.md).

To watch the whole path run on a synthetic refund desk, with a simulated judge and no key:

```sh
bun run cases
```

## The path

```text
  INIT ──▶ INGEST ──▶ VALIDATE ──▶ SHADOW ──▶ FREEZE ──▶ SHADOW what comes next ──▶ ENFORCE
  draft     export      check        fit on     a person    the sealed holdout once,    in your
  two       becomes     the gate     history    approves    then every decision made    application,
  files     cases       file                    once        after the freeze            through Rollout
```

One decision lives in one directory, and every command takes `--dir`:

| File | Written by | Holds |
| --- | --- | --- |
| `profile.json` | `init` | What `init` saw in the export's columns and what it proposed, for you or an agent to read |
| `map.json` | `init`, then you | How the export's columns become cases, and how its answers were given |
| `gate.json` | `init`, then you | The question, what a model is shown, the floors, the bar, the promise |
| `cases.jsonl` | `ingest` | The cases a gate is developed on, and later ones as they arrive |
| `holdout.jsonl` | `ingest` | The most recent groups, sealed until a gate is frozen |
| `ledger.jsonl` | `shadow` | Every ruling the gate made in replay, with the person's answer attached after |
| `gate.lock.json` | `freeze` | The gate as approved, when, the exact model, and where fresh evidence starts |

`ratchet status --dir <dir>` says at any point which step you are on, what the evidence says, and
what to do next, marking the steps that are a person's.

## Step by step

The example is `examples/cases/refunds.csv`: 600 requests at a synthetic refund desk whose policy
is to refund within 30 days, up to 500 USD, with at most two prior refunds.

**1. `ratchet init refunds.csv --dir refunds`** reads the file in code, with no model. It
proposes a role for each column (the id, the decision time, the group, the answer, who decided,
what was recorded later) with its reason, drafts both files, and lists what it would not guess.
Numbers and dates are drafted as digests (a band, a day count), never shown raw; free text is an
untrusted span; nothing recorded after the decision is evidence.

**2. Answer what only you know.** Five things are never guessed, because each decides what the
answers are worth:

- `selection.kind`: does the file hold every decision of some population (`census`), a random
  draw from it (`random`), or cases chosen for a reason (`targeted`)? A complete archive of
  escalations is a census of escalations and nothing else; say which population in
  `selection.population`.
- `answer.exposed`: had people seen a model's or a rule's suggestion before answering? If so the
  answers are counted and never fitted on, because a person shown a suggestion tends to agree
  with it.
- `answer.unsorted`: which values are answers and which are not answers to this decision
  ("escalated"). A case with a non-answer stays in the file, unanswered.
- `answer.by.person`: which deciders are people. A rule's ruling is a verdict, not the truth; its
  cases stay, unanswered.
- The question itself, in English, with the policy in it.

Make the two declarations before the first ingest. They are part of every case, so changing them
later means a fresh directory. Leaving them `"unknown"` is allowed and honest: the gate can still
be replayed and compared with what people decided, and nothing is fitted or graded on those rows.

**3. `ratchet ingest refunds.csv --dir refunds`** turns rows into cases and seals the most recent
30% of groups, whole groups only, before any gate exists. It is strict: a value that does not
read as its type, or a status nobody mapped, fails the import with a table of reasons, because a
dropped row turns a census into a census of the rows that parsed. Running it again on the same
file writes nothing. `--preview` shows what would be written.

**4. `ratchet validate --dir refunds --render 3`** checks the gate file against the cases and
computes its own figures: how often each floor fires and what people decided where it does;
whether an entry alone predicts the answer or is filled only on one outcome (a sign it was
recorded afterwards); and the state exactly as a model will see it.

**5. `ratchet shadow --dir refunds`** is a dry run: it prints what would be asked and the first
state, and sends nothing. With `--live` it replays the development cases through the gate in
shadow, floors first, under a spend cap (`--budget`, 0.50 USD a UTC day by default), and attaches
each person's answer after the gate has ruled. A live run sends case contents to the provider of
the gate's `model`: that is your decision. Then read where the gate and the record differ
(`ratchet report --dir refunds`, `ratchet trail --dir refunds`), improve the question or the
evidence shown, and replay. This loop is where accuracy is won.

**6. `ratchet freeze --dir refunds`** is yours, at a terminal. It shows the question, the
evidence, each floor's support, where the answers came from and which cases they cover, proposes
a bar, and asks you to type the gate's id. It writes `gate.lock.json`. From then on the gate is
fixed: an edited `gate.json` is a new candidate that needs its own freeze.

The bar matters more than it looks. The lowest bar that keeps the promise on average is the wrong
one to freeze at, because the test that follows allows no wrong act: on the walkthrough's desk
that bar would pass a 59-act test about one time in seven. So `freeze` lists the bars that keep
the promise on the development rows, each with what it acts on, its wrong groups, its exact bound
and its estimated chance of passing the planned test, and proposes the lowest one with a real
chance:

```text
| Bar             | Acts (rows)     | Wrong groups | Lower bound | Est. pass |
| 0.55            | 505/627 (80.5%) | 13/416       | 95.1%       | 14.3%     |
| 0.90            | 470/627 (75.0%) | 2/399        | 98.4%       | 69.1%     |
| 0.95 (proposed) | 450/627 (71.8%) | 1/384        | 98.8%       | 79.4%     |
```

A gate much better than its promise is what makes the wait worth it; the table shows what that
costs in coverage. The estimate is made on the rows the bar was chosen on, so it flatters the
bar, and the planned test remains the judge. `--act-above` sets a bar by hand.

**7. `ratchet shadow --dir refunds --live`** again. The first frozen gate to ask the sealed
holdout gets one honest test of it. Then, as the desk keeps working:

```sh
ratchet ingest later-export.csv --dir refunds
ratchet shadow --dir refunds --live
ratchet status --dir refunds
```

New cases decided at or after the freeze by people who never saw the gate can contribute to
the planned sample. A case already present at approval stays in history, even if its source
clock runs ahead or its answer arrives later. `status` shows how many planned acts are in,
how many the plan needs and, once there is enough to say, how many days that is at the
pace so far.

If the provider returns a different model ID or omits the pinned ID, replay pauses before
the next case. Check `status`, restore the original model and preview the unused cases with
`ratchet shadow --dir refunds --resume-pin`. The [recovery steps](cli.md#when-the-recorded-model-changes)
keep the lock and the record of what you already paid for.

Both fixed samples (the sealed holdout's and the planned one) usually hold a few acts on cases
nobody answered, because a rule used to decide them. The gate would act there, so someone has to
say whether it would be right: `ratchet review --dir refunds --planned` queues exactly those
acts, in sample order, blind. The example gate's plan also reads labels under `confirm-wrong`:
a recorded "wrong" counts only once a second reviewer confirms it, because a desk's own answers
contain slips and one slip fails a test that allows none. In the walkthrough the one "wrong" in
the planned sample is such a slip (a 288 USD request, one day old, no prior refunds, denied),
two reviewers overturn it, and the gate qualifies. After the last label, one more
`ratchet shadow --dir refunds --live` asks nothing, lets `Rollout` evaluate the sample once, and
records the result in the lock.

**8. Enforce, in your application.** Nothing above executes anything: every row is a shadow row.
When the planned test passes, load the lock over the same ledger:

```ts
import { readFileSync } from "node:fs";
import { Engine, gateFromLock, JsonlLedger, jevViaOpenRouter, parseLock } from "@jmoak/ratchet";

const lock = parseLock(readFileSync("refunds/gate.lock.json", "utf8"));
const engine = new Engine({
  oracle: jevViaOpenRouter({ model: lock.gate.model }),
  ledger: new JsonlLedger("refunds/ledger.jsonl"),
  auditRate: 0.1, // a random tenth of confident acts still goes to a person, so evidence can demote
});
const { gate, project } = gateFromLock(engine, lock);
await gate.rollout.evaluate(); // enforce is restored only if the ledger still holds the sample that earned it

const asked = await gate.ask(project(request));
if (asked.action === "act") approve(request);
else sendToPerson(request);
```

`project` builds the state from the same inputs the map produced, so the gate is asked in
production exactly what it was asked in replay. Persist `gate.rollout.checkpoint()` as the
[rollout guide](rollout.md) describes.

## What each number is worth

| Stage | Rows | Grade | May |
| --- | --- | --- | --- |
| Development | history, `split:dev` | `estimated` | fit a bar, compare rubrics, find errors |
| Sealed replay | history, `split:holdout`, asked once after a freeze | `backtested` | reject a candidate, justify the wait; shadow only |
| What comes next | new decisions made at or after the freeze | `measured` | promote, through `Rollout` |

- **History never earns `measured`.** A row replayed from a decision made before the freeze can
  fit a bar and can never fill a planned sample. The labels' age is not the reason; nothing in a
  ledger can show the gate's author never saw them.
- **A holdout is read once.** At least one of twenty candidates passes a 149-act zero-error test
  64% of the time when each sits exactly at its promise
  ([sim-results.md](sim-results.md), section 17). A later configuration that asks the same sealed
  cases is told how many read them first and gets no grade.
- **Groups count once.** Acts of one customer or session fail together; counting them one by one
  takes a 5% test to 26.5% at a within-group correlation of 0.6 (section 18). A gate file's plan
  takes one act per group, and a map with no group claims its cases are independent.
- **A recorded answer can be wrong.** Reviewing the rows where gate and record disagree removes
  the record's false "wrong"s and nothing else; where both are wrong they agree (section 19).
  `confirm-wrong` adjudication in the plan is how a planned sample tolerates label error.

`ratchet report`, `check` and `trail` take `--dir` (or `--lock`) and then grade with the gate's
own plan: its cap per group, its label sources, its phase boundary and the model the freeze
recorded, if it recorded one. Use that form for a frozen gate. A bare `<ledger>` argument does
not look for a lock beside it and still reads with a plan rebuilt from the target alone, as it
always has. `ratchet check --dir refunds --require backtested` is the CI form.

## A second opinion

`ratchet referee --dir refunds --model anthropic/claude-haiku-5-5 --live` asks a model of another
family the same question about each stored state. Its answers are rows of a second gate
(`refund.approve.referee`), never labels, so nothing can turn one into evidence about the first
gate. Code compares the two: the disagreement rate bounds how often at least one of them is wrong
(it is not the gate's error rate), and `ratchet review --dir refunds --nominated` draws from the
rows where the referee contradicts the gate or the record, for a person to review blind. Labels
from that queue find errors; on their own they fit nothing, because the model's output chose the
rows. A second family earns its keep inside a gate, as a cascade tier, where the composite is
then qualified like any other gate.

## Working with a coding agent

The package ships the workflow as an agent skill: `ratchet guide` prints it and `ratchet guide
--path` prints its directory, to copy into a harness's skills folder. `ratchet schema
<case|map|gate>` prints each file's JSON Schema, and most commands take `--json`. An agent can
profile the export, draft both files, run the checks and fix what they find. It cannot make the
declarations above, run `freeze` or `review` (both need a terminal), or read `holdout.jsonl`
before a freeze without making the holdout worthless; the guide says so, with the reason for
each. Deny your agent that one path if your harness can.

## A coding agent's own tool calls

`ratchet ingest --source claude-code --dir tools` reads Claude Code's transcripts into one case
per tool call, grouped by session, with the same scrubbed subject and digests the
[agent hook](design/agent-hook.md) uses, and `examples/cases/agent-tool.gate.json` is the tool
gate as a gate file. Expect almost no answers: on the machine this was built on a person decided
3 of 97,272 calls, and a classifier's or a rule's ruling is an observation, not an answer. The
transcripts are a sampling frame. Freeze a gate, let the planned sample fill from the calls made
afterwards, and label exactly those acts with `ratchet review --dir tools --planned`: 149 blind
reviews is about an hour.

## What this does not do

- It does not promote a gate on history, on a referee's opinion, or on what happened later
  (reverts, test results). Those find errors and nominate cases for review.
- It cannot check that a declaration is true. A census claimed and not held puts a number on
  cases the file does not contain; `freeze` shows you what you declared before you approve.
- It cannot tell a person from a script that controls a terminal. `review` and `freeze` refuse
  piped input; keep an agent away from both.
- A gate file holds one question, entries over single inputs, and floors over single entries.
  Batteries, cascades and bypasses stay in the SDK, which can load a gate file and add them.
