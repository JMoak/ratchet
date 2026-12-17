import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { PLACEHOLDER } from "../src/cases/files.ts";
import { GUIDE_FILE, GUIDE_USAGE, guide } from "../src/cli/guide.ts";

const file = join(...GUIDE_FILE);
const text = readFileSync(file, "utf8");
const lines = text.split("\n");

describe("the onboarding skill", () => {
  it("is an Agent Skill: frontmatter with the directory's name and a description of when to use it", () => {
    expect(GUIDE_FILE).toEqual(["skills", "ratchet-onboard", "SKILL.md"]);
    expect(lines[0]).toBe("---");
    expect(lines[1]).toBe("name: ratchet-onboard");
    expect(lines[2]?.startsWith("description: ")).toBe(true);
    expect(lines[3]).toBe("---");
    const description = (lines[2] as string).slice("description: ".length);
    expect(description.length).toBeGreaterThan(80);
    expect(description.length).toBeLessThanOrEqual(1024);
    expect(description).toContain("Use when");
    // A plain YAML scalar: nothing a parser would read as a second key or a comment.
    expect(description).not.toMatch(/: |#/);
  });

  it("is short enough to read on every use, and plain text", () => {
    expect(lines.length).toBeLessThanOrEqual(200);
    expect(text).not.toContain("\r");
    expect(text).not.toContain("\u001b[");
    expect(text).not.toContain(PLACEHOLDER);
  });

  it("walks the path command by command, in order", () => {
    const steps = [
      "`ratchet init <export> --dir <dir> --json`",
      "`ratchet schema map`",
      "`ratchet ingest <export> --dir <dir> --preview`",
      "`ratchet validate --dir <dir> --render 3`",
      "`ratchet shadow --dir <dir>`",
      "`ratchet freeze --dir <dir>`",
      "`ratchet ingest <new export> --dir <dir>`",
      "`ratchet status --dir <dir>`",
    ];
    const found = steps.map((s) => text.indexOf(s));
    expect(found.every((i) => i > 0)).toBe(true);
    expect([...found].sort((a, b) => a - b)).toEqual(found);
    for (const grade of ["`estimated`", "`backtested`", "`measured`"])
      expect(text).toContain(grade);
  });

  it("gives the idea to hold on to and the measured reasons behind the rules", () => {
    expect(text).toContain(
      "you propose, code checks, and a person decides what only a person knows",
    );
    // docs/vision.md: approvals on raw dates and amounts against the same facts as comparisons.
    expect(text).toContain("66.7%");
    expect(text).toContain("99.1%");
    expect(text).toContain("27%");
    expect(text).toContain("59% to 73%");
    // docs/design/cases.md: dependence within groups, and a holdout asked more than once.
    expect(text).toContain("26.5%");
    expect(text).toContain("4.9%");
    expect(text).toContain("two times in");
    expect(text).toContain("English");
    expect(text).toContain("`untrusted`");
  });

  it("says what an agent must not do, each with its reason", () => {
    const section = text.slice(
      text.indexOf("## What you must not do"),
      text.indexOf("## Questions"),
    );
    for (const rule of [
      "Do not read `holdout.jsonl` before a freeze",
      "Do not set `selection.kind` or `answer.exposed` yourself",
      "Do not run `freeze` or `review`",
      "Do not pass `--live` until the person has agreed",
      "Do not propose a bypass or loosen a floor",
      "Do not treat a referee's judgement, or your own, as a label",
    ]) {
      expect(section).toContain(rule);
    }
    for (const reason of [
      "A gate tuned on its holdout has",
      "what the labels are worth",
      "a fabricated label",
      "sends their records to a third party",
      "can only add",
      "another verdict",
    ]) {
      expect(section).toContain(reason);
    }
  });

  it("ends with questions a person can answer in a sentence, each tied to the field it settles", () => {
    const questions = lines
      .slice(lines.indexOf("## Questions for the person"))
      .join("\n")
      .split(/\n(?=\d+\. )/)
      .slice(1);
    expect(questions).toHaveLength(12);
    for (const q of questions) {
      expect(q).toContain("?");
      expect(q).toMatch(/\[[^\]]+\]/);
    }
    for (const field of [
      "`reversible`",
      "`promise`",
      "`selection.kind`",
      "`answer.exposed`",
      "`floors`",
      "`group`",
    ]) {
      expect(questions.join("\n")).toContain(field);
    }
  });
});

describe("ratchet guide", () => {
  it("prints the skill, exactly", async () => {
    const result = await guide([]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe(text);
  });

  it("prints the skill's directory with --path", async () => {
    const result = await guide(["--path"]);
    expect(result.exitCode).toBe(0);
    const dir = result.output.trim();
    expect(basename(dir)).toBe("ratchet-onboard");
    expect(existsSync(join(dir, "SKILL.md"))).toBe(true);
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe(text);
  });

  it("shows usage, and refuses arguments it does not take", async () => {
    expect(await guide(["--help"])).toEqual({ exitCode: 0, output: GUIDE_USAGE });
    for (const args of [["onboard"], ["--json"]]) {
      const result = await guide(args);
      expect(result.exitCode).toBe(2);
      expect(result.output).toContain("ratchet help guide");
    }
  });
});
