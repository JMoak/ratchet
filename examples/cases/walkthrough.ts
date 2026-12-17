/**
 * The onboarding path, run end to end on a synthetic refund desk: `bun run cases`.
 *
 * It runs the real commands, in the order a team would, and prints what each prints: an export of
 * decisions already made becomes cases, a gate file is checked against them, history is replayed
 * in shadow, a person freezes the gate, the sealed holdout tests it once, a later export of
 * decisions made after the freeze fills the planned sample, and the application that finally
 * enforces loads the lock. No network and no key: the judge is `desk-judge.ts`, a simulation that
 * is sure far from a policy limit and unsure near one.
 *
 * Two things here are scripted that are a person's in real use, and the output says so where
 * they happen: the declarations in `map.json` about how the answers were given, and the approval
 * at `freeze`. Everything is written under a temporary directory, printed at the start, so the
 * files can be read afterwards.
 */

import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { foldCases, parseCases } from "../../src/cases/case.ts";
import { gateFromLock, parseLock } from "../../src/cases/lock.ts";
import { freeze, ingest, init, review, shadow, status, validate } from "../../src/cli/main.ts";
import { Engine } from "../../src/engine.ts";
import { JsonlLedger } from "../../src/ledger/ledger.ts";
import { deskJudge } from "./desk-judge.ts";
import { refundsCsv } from "./make-refunds.ts";

const HISTORY_ROWS = 2400;
const LATER_ROWS = 600;
const SEED = 20261217;

const here = (name: string): string => fileURLToPath(new URL(`./${name}`, import.meta.url));

const out = (text: string): void => {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
};

const step = (title: string, why: string): void => out(`\n## ${title}\n\n${why}\n`);

/** Print a command as typed, run it, print what it printed, and stop the walkthrough if it failed. */
async function run(
  shown: string,
  command: () => Promise<{ readonly exitCode: number; readonly output: string }>,
  keep?: (output: string) => string,
): Promise<string> {
  out(`$ ratchet ${shown}\n`);
  const result = await command();
  out(keep === undefined ? result.output : keep(result.output));
  if (result.exitCode !== 0) {
    throw new Error(`walkthrough stopped: "ratchet ${shown}" exited ${result.exitCode}`);
  }
  return result.output;
}

/** The first `n` lines, with a note of how many were left out. */
const head =
  (n: number) =>
  (output: string): string => {
    const lines = output.trimEnd().split("\n");
    return lines.length <= n
      ? output
      : `${lines.slice(0, n).join("\n")}\n... (${lines.length - n} more lines)\n`;
  };

/**
 * A stand-in for the person at the terminal. It answers each card from the state the card shows
 * and nothing else, by the desk's written policy: refuse when any comparison says "exceeds".
 */
function policyReviewer() {
  const printed: string[] = [];
  let card = "";
  return {
    printed,
    io: {
      print: (text: string): void => {
        printed.push(text);
        if (/--- \d+ of \d+ ---/.test(text)) card = text;
      },
      ask: async (): Promise<string> =>
        /^(?:amount|purchase age|prior refunds): .*\bexceeds\b/m.test(card) ? "n" : "y",
    },
  };
}

const dir = mkdtempSync(join(tmpdir(), "ratchet-desk-"));
const judge = deskJudge();

out("# From decisions already made to a gate that may act\n");
out(
  `A synthetic refund desk, a simulated judge, the real commands. Files are written to:\n${dir}\n`,
);

step(
  "1. An export, and what init makes of it",
  `The desk exported ${HISTORY_ROWS} past refund requests: what was asked, what was decided, by whom. \`init\` reads the file in code, with no model, and drafts a map and a gate file. It guesses each column's role and says why, and it refuses to guess what only a person knows.`,
);
const history = join(dir, "history.csv");
writeFileSync(history, refundsCsv({ rows: HISTORY_ROWS, seed: SEED }));
const draft = join(dir, "draft");
await run("init history.csv --dir draft", () => init([history, "--dir", draft]), head(22));
out(
  "The rest of that output lists what init would not guess: which cases the file holds, whether people had seen a suggestion before answering, what each answer value means, who is a person, and the question itself. A person answers those; here the finished files are examples/cases/map.json and gate.json.",
);
copyFileSync(here("map.json"), join(dir, "map.json"));
copyFileSync(here("gate.json"), join(dir, "gate.json"));

step(
  "2. Ingest: rows become cases, and the most recent groups are sealed",
  "Each row becomes a case: the evidence known at decision time, the answer a person gave, and what happened later, kept apart. Rows a rule decided and rows escalated stay in the population without an answer. The most recent customers are set aside in holdout.jsonl before any gate has seen anything.",
);
await run("ingest history.csv --dir .", () => ingest([history, "--dir", dir]));

step(
  "3. Validate: the gate file against the cases, with figures computed here",
  "No model is asked. Each floor is shown with how often it fires and what people decided where it does, and the last block is one case exactly as a model would see it: numbers and dates already turned into the comparisons the policy turns on.",
);
await run("validate --dir . --render 1", () => validate(["--dir", dir, "--render", "1"]));

step(
  "4. Shadow: replay history through the gate, changing nothing",
  "The gate rules on each development case as it would have, floors first, and only then is the person's recorded answer attached. Every row is history, so it can fit a bar and can never promote the gate.",
);
await run("shadow --dir . --live", () =>
  shadow(["--dir", dir, "--live", "--budget", "5"], { oracle: judge }),
);
await run("status --dir .", () => status(["--dir", dir]));

step(
  "5. Freeze: the one step that is a person's",
  "Freeze shows the question, the evidence, each floor's support and where the answers came from. It compares how many requests each bar covers with its estimated chance of passing the planned test. A person must type the gate's id at a terminal to approve it. This walkthrough answers for them.",
);
const shown: string[] = [];
await run("freeze --dir . --approved-by walkthrough", async () => {
  const result = await freeze(["--dir", dir, "--approved-by", "walkthrough"], {
    print: (text) => shown.push(text),
    ask: async () => "refund.approve",
  });
  return { exitCode: result.exitCode, output: `${shown.join("")}${result.output}` };
});

step(
  "6. The sealed holdout, read once",
  "The first frozen gate to ask the holdout gets one test on the first eligible acts, one per customer. A pass earns `backtested`, which is evidence about history and still cannot promote.",
);
await run("shadow --dir . --live", () =>
  shadow(["--dir", dir, "--live", "--budget", "5"], { oracle: judge }),
);
await run("status --dir .", () => status(["--dir", dir]));

step(
  "7. What comes next: decisions made after the freeze",
  `The desk keeps working and exports again: ${LATER_ROWS} requests decided after the freeze, by people who never saw the gate. However they arrive, they are fresh evidence, and the same two commands add them to the planned sample.`,
);
const frozenAt = Date.parse(parseLock(readFileSync(join(dir, "gate.lock.json"), "utf8")).frozenAt);
const later = join(dir, "later.csv");
writeFileSync(
  later,
  refundsCsv({
    rows: LATER_ROWS,
    seed: SEED + 1,
    start: frozenAt + 60_000,
    days: 30,
    firstRequest: HISTORY_ROWS + 1,
  }),
);
await run("ingest later.csv --dir .", () => ingest([later, "--dir", dir]), head(6));
await run("shadow --dir . --live", () =>
  shadow(["--dir", dir, "--live", "--budget", "5"], { oracle: judge }),
);
await run("status --dir .", () => status(["--dir", dir]));

step(
  "8. Blind review of the acts nobody answered",
  "Both fixed samples hold acts on cases no person ever answered: a rule used to approve small requests, so the record has a ruling there and no answer. The gate would act on them, so someone has to say whether it would be right. `review --planned` queues exactly those acts, in sample order, and shows the reviewer the state and the question and nothing about the gate's answer. It needs a person at a terminal; here a stand-in answers each card by the desk's written policy.",
);
const reviewer = policyReviewer();
await run("review --dir . --planned --reviewer walkthrough", async () => {
  const result = await review(
    ["--dir", dir, "--planned", "--reviewer", "walkthrough"],
    reviewer.io,
  );
  const cards = reviewer.printed.join("").split(/(?=\n--- \d+ of \d+ ---)/);
  const first = cards.slice(0, 2).join("");
  const more = cards.length > 2 ? `\n... (${cards.length - 2} more cards)\n` : "";
  return { exitCode: result.exitCode, output: `${first}${more}\n${result.output}` };
});
out(
  "\nThe gate's plan reads labels under `confirm-wrong`: a recorded \"wrong\" counts only once a second reviewer confirms it, because a desk's own answers contain slips and one slip would fail a test that allows no wrong act. The queue therefore also held any act whose only label said the gate was wrong. Where the first reviewer disagreed with the record, the two votes are tied and someone else breaks the tie:\n",
);
const second = policyReviewer();
await run("review --dir . --planned --reviewer second", async () => {
  const result = await review(["--dir", dir, "--planned", "--reviewer", "second"], second.io);
  const cards = second.printed.join("").split(/(?=\n--- \d+ of \d+ ---)/);
  return { exitCode: result.exitCode, output: `${cards.slice(0, 2).join("")}\n${result.output}` };
});
out(
  "\nWith every act of both samples settled, one more replay asks nothing new, lets `Rollout` evaluate the planned sample once, and saves the result in the lock.\n",
);
await run("shadow --dir . --live", () =>
  shadow(["--dir", dir, "--live", "--budget", "5"], { oracle: judge }),
);
await run("status --dir .", () => status(["--dir", dir]));

step(
  "9. The application that enforces",
  "Nothing above executed a refund: every row is a shadow row. Enforcing happens in the application, which loads the lock over the same ledger. `Rollout` restores enforce only after re-deriving the planned sample that earned it.",
);
const lock = parseLock(readFileSync(join(dir, "gate.lock.json"), "utf8"));
const engine = new Engine({ oracle: judge, ledger: new JsonlLedger(join(dir, "ledger.jsonl")) });
const { gate, project } = gateFromLock(engine, lock);
const rollout = await gate.rollout.evaluate();
out(`gate.rollout.evaluate()  ->  ${rollout.mode}: ${rollout.reason}\n`);
const cases = foldCases(parseCases(readFileSync(join(dir, "cases.jsonl"), "utf8")));
for (const c of cases.slice(-4)) {
  const asked = await gate.ask(project(c.snapshot.input), { baseline: "review" });
  out(
    `gate.ask(${c.id})  ->  ${asked.action}${asked.ruling.floor !== undefined ? ` (floor: ${asked.ruling.floor})` : ""}, go ${asked.ruling.go.toFixed(3)}`,
  );
}
if (rollout.mode === "enforce") {
  out(
    "\nThe gate qualified on decisions made after its freeze and acts only at or above its bar. Everything else still goes to a person. Turn audits on (`auditRate`) so evidence can demote it.",
  );
} else if (rollout.acceptance?.status === "awaiting-labels") {
  const { unlabelled, plan } = rollout.acceptance;
  out(
    `\nThe gate stays in shadow. The planned test has no verdict yet because ${unlabelled} of its ${plan.sampleSize} acts still need labels. See \`ratchet status\` for the next step.`,
  );
} else {
  out(
    "\nThe gate stays in shadow. See `ratchet status` for the planned test result and next step.",
  );
}
