import type { Question, Verdict } from "../types.ts";

/** An unknown option or rubric level is a mapping error, never a vote against the oracle. */
export function truthFits(question: Question, truth: boolean | string): boolean {
  if (question.kind === "judge") return typeof truth === "boolean";
  return (
    typeof truth === "string" &&
    (question.kind === "pick" ? question.options : question.levels).includes(truth)
  );
}

/** Score the leading answer. Acting on the other side of a judge is a separate policy choice. */
export function leadMatches(verdict: Verdict, truth: boolean | string): boolean {
  switch (verdict.kind) {
    case "judge":
      return verdict.pYes >= 0.5 === truth;
    case "pick":
      return verdict.choice === truth;
    case "rate":
      return verdict.level === truth;
  }
}
