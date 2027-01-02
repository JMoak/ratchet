# Cases and gate files: onboarding from decisions already made

2026-12-17. Design for the 0.4 onboarding path. It rests on five reviews made for it (an ingestion
audit, the statistics of imported and machine-supplied labels, a process review, a catalogue of
data sources, and a study of teachers, referees and agent-run onboarding) and extends
[gate-and-state](gate-and-state.md), [evidence-grades](evidence-grades.md),
[recipe-forge](recipe-forge.md) and the [rollout guide](../rollout.md). The invariants in
`AGENTS.md` bind it.

## The problem

A gate earns the right to act from its own record, and until now the only way to build that
record was to write a gate in TypeScript, wire it into an application, run it in shadow and label
rows one at a time. The keywork pilot got nine answers in two days; at that rate an estimate takes
a week and 149 acts take months. A newcomer makes at least twelve design choices before the first
row that can be reviewed.

Most teams that would use a gate already hold the evidence: thousands of past decisions, each
with what was known at the time and what a person decided. Nothing read them. Three bespoke
importers existed (the agent hook, the keywork reader, the forge case import) with no contract in
common, and each could leave a row unlabelled for good if it stopped between asking and
labelling.

## The path

```text
  INIT ──▶ INGEST ──▶ SHADOW ──▶ FREEZE ──▶ SHADOW what comes next ──▶ ENFORCE ──▶ AUDIT
  profile   history    fit on     a person   every decision made        through     as before
  the file  becomes    the past   approves   after the freeze counts    Rollout
            cases                 once       toward the planned sample
```

No application code is written until a gate has earned enforcement. Three files describe a
decision, all data, none code:

| File | Schema | Says |
| --- | --- | --- |
| `cases.jsonl` | `ratchet.case/1` | What was faced, what was answered, what happened later |
| `map.json` | `ratchet.map/1` | How one export's columns become cases, and how its answers were given |
| `gate.json` | `ratchet.gate/1` | The question, how a case becomes a state, floors, policy, promise, plan |

`ratchet freeze` writes a fourth, `gate.lock.json`: the gate file as approved, the instant it was
frozen, and the rollout checkpoint that marks where fresh evidence starts. By convention they
live in one directory with the ledger, and every command that reads or writes a decision takes
`--dir`. The sealed holdout is a
file of its own beside them, `holdout.jsonl`, so that "do not read the holdout before a freeze"
is a rule about one path.

## Cases

A case is one instance of a decision as it was faced. It exists before any gate, model or rubric
does, so the same cases can be replayed through any number of candidate gates, and a new export
appends to the same file. `cases.jsonl` is append-only JSON Lines, one event a line:

- **snapshot**: `task`, `id`, `at` (when the decision was faced, from the source system, or
  `null`), `input` (flat scalars: the evidence available at decision time and nothing later),
  `group` (the unit of independence: a customer, a session, a template), `selection` (how the
  case came to be in the file) and `split` (`dev` or `holdout`, fixed at ingest).
- **answer**: `truth`, `at`, `source`, `route` (`direct`, `review`, `inferred`, `outcome`) and
  `exposed` (had the person seen a model's suggestion: `true`, `false`, `"unknown"`).
- **observation**: a named property observed later (`reverted`, `ci`, `refund_reversed`), its
  value, time and source. Observations nominate cases for review and are never labels.

One snapshot per id; a second identical one is ignored and a conflicting one is an error, never a
silent replacement. An answer is the person's reply to the decision, not a copy of what a model
said, and a prior verdict never enters `input` (invariant 8). A row a rule, a bot or a classifier
decided, or whose recorded value is not an answer to this decision ("escalated"), keeps its case
and has no answer: the population stays whole, and the machine's ruling is an observation.

### What an answer is worth is decided in code

The file declares how an answer was obtained; code decides what that earns. The class is a
function of route and exposure, and the ledger source written is one the registry already names,
so no imported label is ever unsourced (an absent source reads as trusted) or self-described:

| route | exposed | class | ledger source |
| --- | --- | --- | --- |
| `review` | `false` | `blind` | `case:blind:<source>` |
| `direct` | `false` | `census` | `case:census:<source>` |
| `direct` or `review` | `true` or `"unknown"` | `moment` | `case:assisted:<source>` |
| `inferred` | any | `consequence` | `case:inferred:<source>` |
| `outcome` | any | `consequence` | `case:outcome:<source>` |

Who answered is one question; which cases are present is another. `selection.kind` records the
second: `census` (every decision of the stated population in the period), `random` (a uniform
draw from it), `targeted` (chosen for a reason related to content or outcome) or `unknown`. Rows
from a targeted or unknown selection carry a `selection:` tag and are never unselected rows, so
no bar is fitted on them and no grade reads them (invariant 5). A complete archive of escalations
is a census of escalations and of nothing else; `selection.population` says so in words, and the
report repeats it.

`ratchet init` writes `exposed: "unknown"` and `selection.kind: "unknown"`, lists answer values
it will not interpret under `unsorted`, and leaves the list of deciders who are people empty.
Imported numbers stay descriptive until a person replaces the first two, and ingest refuses the
map outright until the last two are settled: an agent can do the legwork, and cannot make the
declarations that decide which rows are labels and what the labels are worth. Both declarations
are part of every case, so they are made before the first ingest; changing them afterwards means
a fresh directory.

## The gate file

`GateSpec` holds functions (floors, bypasses, combiners) and omits the state mapping, which is
where accuracy is won. A gate file is the serialisable subset plus the mapping, in closed
vocabularies, so that generated text can propose a gate and cannot install code:

- `question`: one judge, pick or rate question with a stable id. English (invariant 9).
- `state.entries`: each case input shown is a `field`, a `digest` or an `untrusted` span. Digest
  operations are a closed list over `src/recipes/digest.ts` (`band`, `compare`, `days`,
  `present`, `same`). A number or a date shown as a plain field needs an explicit waiver:
  comparisons are computed in code, never by the model (66.7% to 99.1% on approvals, e2e T3).
  Free text defaults to `untrusted`.
- `floors`: closed predicates (`eq ne gt gte lt lte in missing matches`) over an entry's raw
  value, compiled to `floorOn`, imposing `review` or `refuse`. An absent entry fails closed.
  There are no bypasses in a gate file: a bypass lowers caution, and that stays in code a person
  wrote (invariant 2).
- `reversible`: a required boolean. `false` compiles a one-way-door floor (invariant 6).
- `policy`, `promise`, `plan` (confidence, errors allowed, acts per group), `labels.sources`
  (default blind and census) and the `model` pin.

Everything that changes what the oracle sees or what code does with its answer, except the
policy's numbers, hashes into the gate's `evidenceVersion`; the policy keeps its own hash on
every row, as always. Batteries, compound strategies and bypasses stay in the SDK, which can load
a gate file and add them.

`ratchet validate` checks a gate file against the cases and computes its own figures; it accepts
none from the draft. For each floor: how often it fires and what people decided where it fires.
For each entry: whether a column alone predicts the answer, or is filled only on one outcome (a
field recorded after the decision). Label and observation columns can never be state entries.

## Shadow, freeze, and what each earns

`ratchet shadow` replays cases through the gate in shadow, oldest first: the real `Engine`, the
real floors, a review baseline, a spend cap read from the ledger. The answer is attached after
the gate has ruled and never enters the state. It is resumable at both boundaries: a case whose
row exists without its label has the label repaired, not skipped.

Every row it writes carries `case:<task>:<id>` and `group:<group>`. A case decided before the
gate was frozen also carries `origin:history`, and that tag is the evidence boundary:

| Stage | Rows | Grade | May |
| --- | --- | --- | --- |
| Import | none yet | none | say what the file holds: cases, groups, eligible labels |
| Development | history, `split:dev` | `estimated` | fit a bar, compare rubrics, find errors |
| Sealed replay | history, `split:holdout`, asked once after the freeze | `backtested` | reject a candidate, justify the prospective sample; shadow only |
| What comes next | decisions made at or after the freeze | `measured`, by the planned exact test | promote, through `Rollout` |

**History never earns `measured`.** A planned sample holds only acts whose decisions were made
after the configuration was fixed; a row tagged `origin:history` is not a planned act, so it
cannot promote a gate or fill a planned slot, in `Rollout` or in any reader of the ledger. (A
phase's boundary is a position in the ledger and may sit after a history row; what follows it
still has to be a fresh decision to count.) The labels' age is not the reason (a sealed historical sample supports the same exact
bound); the reasons are that nothing in the ledger can show a rubric's author never saw the
holdout, and that the claim a gate needs is about the deployment it will act in.

**A sealed holdout earns `backtested`.** At ingest the most recent groups by first decision time
are set aside, whole groups only, so development precedes validation in event time and no group
spans the split. They are written to a file of their own and stay unread until a gate is frozen. The first frozen configuration to ask
them gets the plan's exact one-sided bound on the first eligible acts, one per group by default.
A holdout is read once: any later configuration that asks the same cases is told how many read
them before it and gets a description, not a grade. At least one of twenty independent
candidates passes a 149-act zero-error test 64% of the time when each sits exactly at 98%, and
22% when half their errors are shared (section 17 of [sim-results.md](../sim-results.md)), so a
reusable confirmation set is not a confirmation set.

**A prospective decision must be new to the frozen gate.** A weekly export can provide
fresh cases when the source time is at or after `frozenAt` and the person answering never
saw the gate. A case already known at approval stays in history even if its clock ran
ahead. The [lock records these exceptions](../architecture.md#cases-and-gate-files).
That is the fast honest road to `measured`. Import, fit, freeze, and keep importing. At a
hundred decisions a week a 98% promise is tested in weeks, with no labelling beyond the work
already being done. `freeze` records the rollout checkpoint, so `Rollout` is the one authority
for the planned sample in the file path as in the SDK, and a gate promoted from exports carries
its evidence into the application that finally enforces it.

`ratchet freeze` is the one step that is a person's: it shows the question, the evidence map,
each floor with its computed support, and the declared provenance of the labels, and it needs an
interactive terminal. It also proposes the act bar. A bar that only keeps the promise on average
is the wrong one to freeze at, because the planned test that follows allows no wrong act: on the
walkthrough's desk the lowest bar that keeps a 95% promise would pass a 59-act test about one
time in seven. So among the preset edges that keep the promise on the development rows, with a
group counted once, a freeze proposes the one that gives the planned test a real chance, and
shows each edge's coverage and odds so the person sees the trade. `--act-above` overrides it.

### What noise and dependence do to these numbers

- Rows cluster. With 149 acts in fifteen groups, a gate at exactly 98% passes the zero-error test
  4.9% of the time when acts are independent and 26.5% at a within-group correlation of 0.6
  (section 18 of [sim-results.md](../sim-results.md)). One act per group restores the level, and
  the claim is then about groups; `plan.maxPerGroup` defaults to 1 for a gate file. A case without a group counts as a group of its own, so a map
  that names no group is a claim that its cases are independent, and `freeze` shows that claim to
  the person approving.
- Historical labels are noisy. If people marked 2% of right acts wrong, a perfect gate passes 149
  clean acts 4.9% of the time. Blind re-review of the rows where gate and history disagree
  removes that side of the noise and no other: where both are wrong they agree, and stay
  invisible. Bounding the true error needs a uniform blind sample of agreements as well (144
  clean ones at a 3% disagreement rate, more once review confirms any error; section 19 of
  [sim-results.md](../sim-results.md)), so disagreement review is for finding errors, and
  `confirm-wrong` adjudication remains the way a planned sample tolerates reviewer error.

## Referees and teachers

A stronger model is a source of hypotheses. It is never asked whether the gate was right
(invariant 1), and nothing it says is a label.

- **A referee is a second gate.** `ratchet referee` asks the gate's own question, on the stored
  state, of a model of another family, under gate id `<gate>.referee`, in shadow. Its answers are
  decision rows, so no trust setting can turn one into a label and no fit or acceptance test of
  the gate can read it. Code compares the two: their disagreement bounds the share of rows on
  which at least one is wrong (`borrowed` evidence), and the rows where the referee contradicts
  the gate or the recorded answer become a review queue. Labels given through a targeted queue
  are marked, and a row whose only label arrived that way is not an unselected row.
- **What a referee does not buy.** Combining referee labels with human ones (stratified or
  prediction-powered estimates) cut the humans needed to show a 99% gate meets a 98% promise
  from 969 to between 605 and 755 under favourable assumptions, and saved nothing against the
  149-act plan a near-perfect gate uses: a perfect gate still needs 138 human labels for 80%
  power. A second family pays off inside the gate, as a cascade tier (85.8% to 98.5%, e2e T5),
  where the composite is then qualified like any other gate.
- **The teacher is the user's own agent.** A coding agent can read the profile, the development
  cases and the validator's findings and draft `map.json` and `gate.json`. The package ships the
  workflow as a skill file, the commands an agent runs speak `--json` (the two a person runs,
  `freeze` and `review`, do not), and `ratchet schema` prints the three schemas. The holdout is not readable through the CLI before a freeze. What stays a person's:
  the two provenance declarations, the floors, `freeze`, blind review, and the flip to enforce.

## Sources

One generic reader with a map file covers most of where decisions already live: spreadsheets,
warehouse and tool exports, labelling tools, evaluation platforms' score exports. Most of those
already say who gave each label and whether a model went first, which is what the map declares.
An adapter is written only where a source has structure a table cannot carry. The first is
Claude Code's transcripts (`ratchet ingest --source claude-code`): one case per tool call,
grouped by session, with the hook's scrubbed subject and digests. It also corrected a premise.
On the machine it was built on a person decided 3 of 97,272 calls; the rest were settled by a
classifier, a mode or a rule, which are verdicts and become observations. A harness's history is
therefore a sampling frame, not a store of labels, and the way such a gate gets its labels is
blind review of a fixed sample: freeze, let the planned sample fill from the calls made
afterwards, and review exactly those acts (`ratchet review --planned`).

Fixed samples need that queue on any real export, because some of their acts fall on cases
nobody answered (a rule decided them, or the recorded value was not an answer). A sealed or a
planned sample is fixed by position before a label is read, so reviewing its unlabelled acts is
not selection, and its labels count.

## Fixes this design needs from the existing processes

- Review writes each answer as it is given, refuses a piped stdin, and marks the queue a label
  came through. The uniform draw no longer loses the rows a targeted queue labelled first.
- A grade is refused for a class the plan cannot read, at runtime as well as by type.
- `report`, `check`, `trail` and `status` take the frozen gate's plan, so a ledger-only reader
  cannot call a gate measured under a weaker plan than its own (one session's 149 acts read as
  measured where the grouped plan counted ten).
- The shared runner replaces the bespoke loops' "tag seen means done" with "row and label both
  present".
- A rollout that began on an empty ledger keeps its planned sample across a restart, through a
  witness on the phase's first row that the ledger itself writes (`Ledger.stampFirstAppend`). A
  timestamp rule was tried and rejected: a row's time is copied from the oracle.
- A late case from a group that is already sealed joins the sealed side unless it was decided
  after the freeze, so a session in progress at the first ingest does not leak its later calls
  into development.

## Not built

- A grade for history that can promote, or any path by which a referee, a teacher or a
  consequence certifies a gate.
- Expressions, imports or bypasses in a gate file.
- A reusable holdout, or alpha spending across attempts on one. Fresh cases are the way to a
  second confirmation.
- Stratified or weighted qualification. It needs thousands of independent machine-labelled acts
  and planning figures a new user does not have.
- A connector marketplace. One generic reader with a map file covers most sources; an adapter is
  written only where the source has structure a table cannot carry.
- A richer gate-file vocabulary. Entries read one input and floors read one entry, there are no
  conditional entries, and a second model family inside a gate (a cascade tier) is still SDK
  code. The tool gate needed one computed input to stand in for a floor over two digests.
- A hosted review surface or a background collector.
