---
name: ratchet-onboard
description: Onboard a decision into ratchet from an export of decisions people already made. Use when someone has a CSV or JSON Lines file of past decisions (refunds, approvals, triage, moderation, tool permissions) and wants a gate that could make that decision automatically at a measured accuracy, or asks to run ratchet init, ingest, validate, shadow, freeze or status.
---

# Onboard a decision from decisions already made

ratchet lets a team automate a repeated decision without taking a model's word for anything. A
cheap model answers one typed question about each case, code applies hard rules and a threshold
to its answer, and a gate may act only after a planned test, on decisions it had no part in, shows
it keeps the accuracy it promised. ratchet does not make the model better: it sorts cases into
the ones a gate can decide at that accuracy and the ones it hands to a person.

Hold on to one idea: **you propose, code checks, and a person decides what only a person knows.**
The legwork is yours: profile the export, draft the two files, run the checks, fix what they find.
The commands compute every figure themselves and accept none from a draft, so nothing you write
can certify itself. A few facts are about how the organisation worked. A guess at one of them
turns an unexamined file into evidence, so those you ask about and never fill in.

Run commands as `ratchet <command>` (`npx @jmoak/ratchet <command>` if it is not on the path).
`ratchet help <command>` prints a command's usage, and most commands take `--json`. Keep one
decision in one directory and pass it as `--dir`.

## The path

1. **`ratchet init <export> --dir <dir> --json`** reads the file in code, with no model, and
   writes `map.json` (how columns become cases), `gate.json` (a draft gate) and `profile.json`.
   Read `proposals.roles`: a role for each column with its reason. They are guesses from names
   and values, so check each against what the person tells you. Read `open`: what init refused to
   guess, each with the question to ask, what leaving it costs and what each answer earns. Read
   `evidence` (how each input would be shown) and `decisions` (the five that are the person's).
2. **Ask the person** the questions at the end, then edit `map.json` and `gate.json`.
   `ratchet schema map` and `ratchet schema gate` print each file's JSON Schema. Settle the map
   before the first real ingest. Cases are append-only, and a case whose evidence or `selection`
   changes is refused as a conflict, so a changed map means a fresh directory.
3. **`ratchet ingest <export> --dir <dir> --preview`** writes nothing and shows three development
   cases; run it again without `--preview` when the map is right. Rows become cases in
   `cases.jsonl`, and the most recent groups are sealed in `holdout.jsonl`. Read the count of
   "answers a fit can read by provenance": it is zero until both provenance declarations are
   made, and zero is a legitimate result. Read the unanswered counts (skipped values, machine
   decisions), the rejected rows by column and reason, and the split. Fix a rejection in the map
   or the export. `--skip-invalid` makes the file a census of the rows that parsed, which is the
   person's call.
4. **`ratchet validate --dir <dir> --render 3`** checks the gate against development cases, with
   no model. Errors must reach zero. "Alone predicts N of M answers" and "filled almost only for"
   mean an entry was probably recorded after the decision: take it out of `state.entries` unless
   the person confirms it was known beforehand. "Never fires" and "fires where people mostly
   acted" are about floors: report them. Then read the rendered states. That text is everything
   the model sees; could a careful colleague decide from it?
5. **`ratchet shadow --dir <dir>`** replays development cases through the gate in shadow, oldest
   first, with the real floors, and attaches each recorded answer after the gate has ruled.
   Without `--live` no model is asked. With it, case contents go to the provider of the gate's
   `model` and money is spent (see the rules below). While `reversible` is false the gate reviews
   every case and asks nothing, so there is nothing to compare until the person has said the
   action can be undone. Read where the gate and the recorded answers disagree, and find out why:
   a fact missing from the state, a rule the question does not state, a limit digested in the
   wrong place. Fix the gate, validate, replay. This loop on development cases is where accuracy
   is won, and it is yours.
6. **`ratchet freeze --dir <dir>`** is the person's, at a terminal. It shows them the question,
   the evidence, each floor with what the cases say about it, and the declared provenance, fits
   the act bar on development rows and writes `gate.lock.json`. Tell them when the gate is ready
   and what they will be shown. After a freeze the gate file is fixed: a change makes a new gate
   that needs a new freeze.
7. **`ratchet shadow --dir <dir>`** again. The first frozen gate to ask the sealed holdout gets
   one honest test of it, and nothing later can reuse it. Then, as each later export arrives,
   `ratchet ingest <new export> --dir <dir>` and `ratchet shadow --dir <dir>`. Decisions made
   after the freeze are fresh evidence however they arrive.
8. **`ratchet status --dir <dir>`** says where the gate stands: its stage, its grade, how many
   planned acts are in and how many it needs, and the next step. With `--json`, each next step
   names its `actor`: `anyone` is yours to run, `person` is not. Report it as printed. When it
   says a sample's acts are waiting for labels, that is the person's too:
   `ratchet review --dir <dir> --planned`, at a terminal. Turning enforcement on is the person's
   decision, made in their application once the planned test passes (`gateFromLock` over the
   same ledger; `docs/onboarding.md` has the six lines).

The grades, weakest first: `estimated` (development history: fit a bar, compare rubrics, find
errors), `backtested` (the sealed holdout, asked once after a freeze) and `measured` (decisions
made after the freeze, by the planned exact test). Only `measured` promotes a gate, and history
never earns it, because nothing in a ledger can show the gate's author never saw those cases. In
the repository's own evaluation a bar fitted at 98% delivered 91.2% on held-out cases, and the
planned test refused it. A fit is a starting point and not a result.

## Writing the question and the state

Accuracy is won in what the model is shown far more than in how the question is worded.

- **English, and one question.** Write the rubric in English even when the cases are in another
  language, because translated questions cost accuracy. Ask one question whose yes is the action.
  One well-written question was often as good as a battery of sub-questions in the evaluations,
  and a gate file holds exactly one.
- **Put the policy in the prompt.** The model knows nothing of this team's rules. State the
  limits, the windows and the exceptions as the person gave them to you, in the words the state
  uses.
- **Digest every number and date into the comparison the policy turns on.** Models read numbers
  as text. On refund and expense approvals the same model was right 66.7% of the time on raw dates
  and amounts and 99.1% on the same facts stated as comparisons, and no case went the other way.
  Use `days` with a `window`, `compare` with the limit, and `band` at the policy's own cut points
  (init cuts bands where the file's values fall; replace them). Digest the comparison and not just
  the value: a date shown as "1 month ago" made 27% of a desk's automatic approvals wrong at a
  30-day window. A raw number or date needs a signed `asWritten`; do not sign it to pass a check.
- **Free text is an `untrusted` span.** Text a customer or an outside system wrote can say
  anything, including what to decide. Published injection studies flipped 59% to 73% of correct
  decisions with natural-looking text, and markers alone stopped nothing. The span is for the
  record; whatever must hold belongs in a floor, in code.
- **Nothing recorded after the decision.** A resolution note, who decided, a reversal flag: the
  gate will not have them when it acts, so a state that holds one looks excellent on history and
  fails live. init proposes such columns as observations; keep them there. Never show a prior
  model verdict or score either, because rulings fed back into the state start feedback loops.
- **Name the group.** Cases from one customer, session or template err together. With 149 acts in
  fifteen groups, a gate sitting exactly at 98% passes a zero-error test 26.5% of the time at a
  within-group correlation of 0.6, against 4.9% for independent acts. The plan therefore takes one
  act per group, and a map with no group claims every case is independent. Ask before leaving it.

## What you must not do

Each of these makes the result look better than it is, and no later step finds out.

- **Do not read `holdout.jsonl` before a freeze,** with any tool. A gate tuned on its holdout has
  no holdout: twenty tries at a 149-act test pass a gate that sits exactly at 98% two times in
  three. The export holds the same rows, its most recent ones, so work from `profile.json`,
  `ingest --preview` and `cases.jsonl`, and do not read the export's rows yourself.
- **Do not set `selection.kind` or `answer.exposed` yourself,** and do not sort
  `answer.unsorted` or fill `answer.by.person` by inference. They decide which rows count as
  labels and what the labels are worth, and they are facts about how the work was done. Ask, write
  down exactly what you were told, and leave "unknown" where the person is unsure: it is a correct
  value, and a census claimed and not held puts a number on cases the file does not contain.
- **Do not run `freeze` or `review`.** Both need a person at a terminal. A freeze is their
  approval of what they were shown, and a review answer is a label only because a person gave it
  before seeing the model's. An answer you supply is a fabricated label.
- **Do not pass `--live` until the person has agreed** which provider will see the case data and
  what the budget is. It sends their records to a third party and spends their money.
- **Do not propose a bypass or loosen a floor.** A floor is the person's rule and can only add
  caution. When one fires where people mostly acted, show them validate's counts and let them
  decide.
- **Do not treat a referee's judgement, or your own, as a label.** A second model's opinion of the
  gate's answer is another verdict, and scoring the gate against it measures how far two models
  agree. `ratchet referee` yields a queue of disagreements for a person to review, nothing more.
- **Do not edit `cases.jsonl`, `ledger.jsonl` or `gate.lock.json`,** and do not change `gate.json`
  after a freeze to move a number. Report the number.

## Questions for the person

Ask in their words, one at a time. Each takes a sentence to answer. The field it settles is in
brackets.

1. What will the gate do when it says yes, and can that be undone afterwards? [`reversible`, the
   question]
2. What does one wrong automatic action cost, compared with sending one case to a person
   needlessly? [`promise`]
3. Does this file hold every decision of some kind over a period, a random sample of them, or
   cases chosen for a reason? Which kind, and what period? [`selection.kind`,
   `selection.population`]
4. When people made these decisions, had they already seen a suggestion from a model, a rule or a
   score? [`answer.exposed`]
5. Were the answers given as the work was done, by a later review, or read off what happened
   afterwards? [`answer.route`]
6. Which of these deciders are people? (List the values.) [`answer.by.person`]
7. What does each of these values mean: yes, no, or not an answer to this decision? (List them.)
   [`answer.values`, `answer.skip`]
8. What rule does a careful colleague follow: the limits, the windows, the exceptions? [the
   prompt, the digests]
9. Which of these columns were known when the case arrived, and which were filled in afterwards?
   (Name the doubtful ones.) [`input` against `observations`]
10. Which cases share a source, so that a mistake on one makes a mistake on another likely?
    [`group`]
11. Which cases must always go to a person, whatever a model says? [`floors`]
12. Before any live run: which model provider may see this data, and what may it cost? [`model`,
    the budget]

When the person cannot answer 3 or 4, say what that leaves. The gate can still be replayed and
compared with what people decided, and nothing is fitted or graded on those rows until someone who
knows can say.
