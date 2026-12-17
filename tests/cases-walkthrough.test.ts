import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { parseJsonlLedger } from "../src/ledger/ledger.ts";
import { caseTagOf, isHistory, isHoldout } from "../src/ledger/origin.ts";

it("runs the refund walkthrough in isolation and keeps replay in shadow through the last review", async () => {
  const root = await mkdtemp(join(process.cwd(), "ratchet-walkthrough-"));
  try {
    // Confine the script's writes even if a command accidentally uses an absolute path.
    // The walkthrough's run() throws on every nonzero command result.
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--experimental-transform-types",
        "--permission",
        "--allow-fs-read=*",
        `--allow-fs-write=${join(root, "ratchet-desk-*")}`,
        resolve("examples/cases/walkthrough.ts"),
      ],
      { cwd: root, env: { ...process.env, TMP: root, TEMP: root, TMPDIR: root } },
    );
    expect(stdout.match(/^## .+/gm)).toEqual([
      "## 1. An export, and what init makes of it",
      "## 2. Ingest: rows become cases, and the most recent groups are sealed",
      "## 3. Validate: the gate file against the cases, with figures computed here",
      "## 4. Shadow: replay history through the gate, changing nothing",
      "## 5. Freeze: the one step that is a person's",
      "## 6. The sealed holdout, read once",
      "## 7. What comes next: decisions made after the freeze",
      "## 8. Blind review of the acts nobody answered",
      "## 9. The application that enforces",
    ]);
    expect([...stdout.matchAll(/^\$ ratchet (\w+)/gm)].map((m) => m[1])).toEqual([
      "init",
      "ingest",
      "validate",
      "shadow",
      "status",
      "freeze",
      "shadow",
      "status",
      "ingest",
      "shadow",
      "status",
      "review",
      "review",
      "shadow",
      "status",
    ]);
    expect(stdout).toContain("gate.rollout.evaluate()  ->");
    const names = await readdir(root);
    expect(names).toEqual([expect.stringMatching(/^ratchet-desk-/)]);
    const dir = join(root, ...names);
    expect(stdout).toContain(dir);
    const rows = parseJsonlLedger(await readFile(join(dir, "ledger.jsonl"), "utf8"));
    // The final application calls share this ledger. Only they can lack a case tag.
    const application = stdout.match(/^gate\.ask\(/gm) ?? [];
    expect(application.length).toBeGreaterThan(0);
    const replay = rows.slice(0, -application.length);
    expect(rows.slice(-application.length).every((r) => !caseTagOf(r))).toBe(true);
    expect(replay.some(isHistory)).toBe(true);
    expect(replay.some(isHoldout)).toBe(true);
    expect(replay.some((r) => !isHistory(r))).toBe(true);
    expect(replay.every((r) => caseTagOf(r) && r.mode === "shadow" && r.action === "review")).toBe(
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
