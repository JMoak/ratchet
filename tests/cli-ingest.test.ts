import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { refundRows } from "../examples/cases/make-refunds.ts";
import { foldCases, parseCases } from "../src/cases/case.ts";
import { MAP_SCHEMA } from "../src/cases/files.ts";
import { INGEST_USAGE, ingest } from "../src/cli/ingest.ts";

let dir: string;
const path = (name: string) => join(dir, name);
const write = (name: string, text: string) => writeFile(path(name), text);
const read = (name: string) => readFile(path(name), "utf8");
const run = (...flags: string[]) => ingest([path("in.csv"), "--dir", dir, ...flags]);
const map = {
  schema: MAP_SCHEMA,
  task: "refund",
  id: "id",
  at: "time",
  group: "customer",
  selection: { kind: "census" },
  input: { amount: { from: "amount", type: "number" }, text: { from: "text", type: "text" } },
  answer: {
    from: "status",
    values: { ok: true, no: false },
    source: "desk:agent",
    route: "direct",
    exposed: false,
  },
};
const header = "id,time,customer,amount,text,status\n";
const row = (i: number) =>
  `id-${i},2026-01-${String(i).padStart(2, "0")},c${i},10,${i > 14 ? "SEALED" : "visible"}-${i},ok\n`;
const recentFirst = header + Array.from({ length: 20 }, (_, i) => row(20 - i)).join("");
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ratchet-ingest-"));
  await write("map.json", JSON.stringify(map));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the refund walkthrough", () => {
  it("imports the real export once, keeps every case and separates whole groups", async () => {
    await copyFile("examples/cases/map.json", path("map.json"));
    const args = ["examples/cases/refunds.csv", "--dir", dir, "--json"];
    const first = await ingest(args);
    expect(first.exitCode).toBe(0);
    const rows = refundRows();
    expect(rows).toHaveLength(600);
    const people = rows.filter((r) => r[9] !== "escalated" && r[10]?.startsWith("agent:"));
    const skipped = rows.filter((r) => r[9] === "escalated").length;
    const machine = rows.filter((r) => r[10] === "rule:auto-approve").length;
    // Requests are generated in time order. Set aside the last 30% of first-seen customers.
    const customers = [...new Set(rows.map((r) => r[1]))];
    const held = new Set(customers.slice(-Math.round(customers.length * 0.3)));
    const holdoutSize = rows.filter((r) => held.has(r[1])).length;
    const split = { dev: rows.length - holdoutSize, holdout: holdoutSize };
    const summary = JSON.parse(first.output);
    expect(summary).toMatchObject({
      rows: 600,
      cases: 600,
      groups: customers.length,
      answers: people.length,
      eligible: people.length,
      undated: 0,
      assumedUtc: 0,
      rejected: 0,
      byClass: { census: people.length, moment: 0, consequence: 0, blind: 0 },
      byRoute: { direct: people.length },
      unanswered: { skipped, machine, noAnswer: 0 },
      developmentEligible: people.filter((r) => !held.has(r[1])).length,
      // Snapshot, reversal and answer or unanswered observation, plus each machine ruling.
      written: 3 * rows.length + machine,
      split: { ...split, holdoutGroups: held.size, unsplit: 0 },
    });
    const original = await read("cases.jsonl");
    const sealed = await read("holdout.jsonl");
    const dev = foldCases(parseCases(original));
    const holdout = foldCases(parseCases(sealed));
    expect(dev).toHaveLength(split.dev);
    expect(holdout).toHaveLength(split.holdout);
    expect(new Set(holdout.map((c) => c.snapshot.group))).toEqual(held);
    expect(dev.every((c) => c.snapshot.split === "dev")).toBe(true);
    const groups = new Set(dev.map((c) => c.snapshot.group));
    expect(
      holdout.every((c) => c.snapshot.split === "holdout" && !groups.has(c.snapshot.group)),
    ).toBe(true);
    const cases = [...dev, ...holdout];
    expect(
      cases
        .filter((c) => c.answers.length)
        .map((c) => c.id)
        .sort(),
    ).toEqual(people.map((r) => r[0]));
    const observations = cases.flatMap((c) => c.observations);
    expect(observations.filter((o) => o.property === "machine_answer")).toHaveLength(machine);
    expect(observations.filter((o) => o.property === "unanswered")).toHaveLength(skipped);
    expect(observations.filter((o) => o.property === "reversed" && o.value === true)).toHaveLength(
      rows.filter((r) => r[12] === "true").length,
    );
    expect(dev[0]).toMatchObject({
      task: "refund.approve",
      id: "R-00001",
      snapshot: {
        group: "C-0056",
        input: { plan: "free", amount: 48.06, prior_refunds: 0, reason: rows[0]?.[8] },
      },
      answers: [
        { source: "desk:agent", route: "direct", exposed: false, truth: true, at: rows[0]?.[11] },
      ],
    });
    for (const c of cases) {
      expect(Object.keys(c.snapshot.input).sort()).toEqual([
        "amount",
        "currency",
        "plan",
        "prior_refunds",
        "purchased_at",
        "reason",
        "requested_at",
      ]);
    }
    const again = await ingest(args);
    expect(again.exitCode).toBe(0);
    expect(JSON.parse(again.output)).toMatchObject({
      written: 0,
      newEvents: 0,
      split,
    });
    expect(await read("cases.jsonl")).toBe(original);
    expect(await read("holdout.jsonl")).toBe(sealed);
  });
});

describe("sealing and appending", () => {
  it("never previews a holdout even when it comes first, and preview creates no files", async () => {
    await write("in.csv", recentFirst);
    const before = await readdir(dir);
    const text = await run("--preview");
    expect(text.exitCode).toBe(0);
    expect(text.output).toMatch(
      /^Import: 20 cases in 20 groups.*20 census.*accuracy not yet established/,
    );
    expect(text.output).toContain("Next: ratchet ingest");
    expect(text.output).not.toContain("SEALED");
    const preview = await run("--json", "--preview");
    expect(preview.output).not.toContain("SEALED");
    const data = JSON.parse(preview.output);
    expect(data).toMatchObject({ written: 0, newEvents: 40, split: { dev: 14, holdout: 6 } });
    expect(data.preview.map((c: { id: string }) => c.id)).toEqual(["id-14", "id-13", "id-12"]);
    expect(await readdir(dir)).toEqual(before);
    const result = await run();
    expect(result.output).toContain("Next: ratchet validate --dir");
    expect(result.output).not.toContain("SEALED");
    expect(await read("cases.jsonl")).not.toContain("SEALED");
    expect(await read("holdout.jsonl")).toContain("SEALED");
    expect(foldCases(parseCases(await read("cases.jsonl"))).slice(0, 3)).toEqual(data.preview);
    const after = await run("--preview", "--holdout-share", "0");
    expect(after.output).not.toContain("SEALED");
    expect(after.output).toContain("0 new events");
  });

  it("keeps new answers on the old side, and appends late and fresh ids without splits", async () => {
    await write("in.csv", recentFirst);
    expect((await run()).exitCode).toBe(0);
    const oldMain = await read("cases.jsonl");
    const oldHoldout = await read("holdout.jsonl");
    await write("cases.jsonl", oldMain.trimEnd());
    await write(
      "in.csv",
      header + row(20).replace(",ok", ",no") + row(1) + row(21) + row(2).replace("id-2", "late"),
    );
    const result = await run("--json", "--holdout-share", "0");
    expect(JSON.parse(result.output)).toMatchObject({
      written: 5,
      split: { unsplit: 2, holdout: 1, dev: 1 },
    });
    const main = await read("cases.jsonl");
    const sealed = await read("holdout.jsonl");
    expect(main.startsWith(oldMain)).toBe(true);
    expect(sealed.startsWith(oldHoldout)).toBe(true);
    const appended = foldCases(parseCases(main)).slice(-2);
    expect(appended.map((c) => c.id)).toEqual(["id-21", "late"]);
    expect(appended.every((c) => c.snapshot.split === undefined)).toBe(true);
    expect(foldCases(parseCases(sealed))[0]?.answers.map((a) => a.truth)).toEqual([true, false]);
    expect((await run("--preview")).output).not.toContain("SEALED");
  });

  it("surfaces conflicting snapshot ids from both files before any append", async () => {
    await write("in.csv", recentFirst);
    await run();
    const original = await read("cases.jsonl");
    const sealed = await read("holdout.jsonl");
    await write(
      "in.csv",
      header + row(22) + row(2).replace(",10,", ",11,") + row(20).replace(",10,", ",99,"),
    );
    const result = await run("--skip-invalid");
    expect(result.exitCode).toBe(2);
    expect(result.output).toMatch(/different snapshots.*refund\/id-2, refund\/id-20/);
    expect(result.output).not.toContain("SEALED");
    expect(await read("cases.jsonl")).toEqual(original);
    expect(await read("holdout.jsonl")).toEqual(sealed);
  });

  it("resolves explicit files, format overrides and the sibling holdout default", async () => {
    await write("rows.dat", recentFirst);
    const args = [
      path("rows.dat"),
      "--format",
      "csv",
      "--map",
      path("map.json"),
      "--cases",
      path("history.jsonl"),
      "--holdout-share=0.2",
    ];
    expect((await ingest(args)).exitCode).toBe(0);
    expect(foldCases(parseCases(await read("history.jsonl")))).toHaveLength(16);
    expect(foldCases(parseCases(await read("holdout.jsonl")))).toHaveLength(4);
    expect(
      (
        await ingest([
          path("rows.dat"),
          "--format",
          "csv",
          "--dir",
          dir,
          "--cases",
          path("second.jsonl"),
          "--holdout",
          path("separate.jsonl"),
        ])
      ).exitCode,
    ).toBe(0);
    expect(foldCases(parseCases(await read("separate.jsonl")))).toHaveLength(6);
  });
});

describe("how to read an import", () => {
  it("reports typed rejections, then narrows the census only with explicit consent", async () => {
    await write(
      "in.csv",
      header + row(1) + row(2).replace(",10,", ",junk,") + row(3).replace(",ok", ",new"),
    );
    const refused = await run();
    expect(refused.exitCode).toBe(2);
    expect(refused.output).toMatch(/2 of 3 rows rejected[\s\S]*amount.*id-2[\s\S]*status.*id-3/);
    expect(await readdir(dir)).not.toContain("cases.jsonl");
    const result = await run("--skip-invalid");
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("census of the rows that parsed");
    expect(result.output).toContain("No holdout: 1 dated group, fewer than the minimum of 20");
    expect(foldCases(parseCases(await read("cases.jsonl"))).map((c) => c.id)).toEqual(["id-1"]);
    const again = await run("--json", "--skip-invalid");
    expect(JSON.parse(again.output)).toMatchObject({
      parsedOnly: true,
      rejected: 2,
      rows: 3,
      cases: 1,
      written: 0,
    });
  });

  it.each(["unknown", "targeted"])("explains selection %s and moment labels", async (kind) => {
    await write("in.csv", header + row(1).replace("01-01", "01-01T10:00"));
    await write(
      "map.json",
      JSON.stringify({
        ...map,
        selection: { kind },
        answer: { ...map.answer, exposed: "unknown" },
      }),
    );
    const result = await run();
    expect(result.output).toMatch(/^Import: .*0 answers a fit can read.*1 moment/);
    expect(result.output).toContain("No bar will be fitted on these rows");
    expect(result.output).toContain("selection.kind as census or random");
    expect(result.output).toContain("counted and never fitted on");
    expect(result.output).toContain("answer.exposed as false");
    expect(result.output).toContain("Assumed UTC for 1");
  });

  it("accepts NDJSON, and reports a malformed export as one JSON error", async () => {
    await write(
      "in.ndjson",
      JSON.stringify({
        id: "x",
        time: null,
        customer: null,
        amount: 10,
        text: "hello",
        status: "no",
      }),
    );
    const args = [path("in.ndjson"), "--dir", dir, "--json"];
    expect(JSON.parse((await ingest(args)).output)).toMatchObject({
      cases: 1,
      answers: 1,
      groups: 0,
      undated: 1,
    });
    const original = await read("cases.jsonl");
    await write("in.ndjson", "{}\nnull\n");
    const result = await ingest([...args, "--skip-invalid"]);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.output).error).toContain("line 2");
    expect(await read("cases.jsonl")).toBe(original);
  });
});

describe("usage errors", () => {
  it("offers help, and refuses bad flags, paths, maps and structural damage without a crash", async () => {
    expect(await ingest(["-h"])).toEqual({ exitCode: 0, output: INGEST_USAGE });
    await write("in.csv", header + row(1));
    const args = [path("in.csv"), "--dir", dir];
    for (const argv of [
      [],
      [path("in.csv")],
      [path("in.csv"), "--map", path("map.json")],
      ["missing.csv", "--dir", dir],
      [...args, "extra"],
      [...args, "--unknown"],
      [...args, "--format", "tsv"],
      [...args, "--holdout-share", "NaN"],
      [...args, "--holdout-share", "-1"],
      [...args, "--holdout-share", "1"],
      [...args, "--holdout", path("cases.jsonl")],
      [...args, "--cases", path("in.csv")],
      [...args, "--cases", dir],
    ]) {
      const result = await ingest(argv);
      expect(result.exitCode).toBe(2);
      expect(result.output).not.toContain("internal error");
    }
    await write("cases.jsonl", "not JSON");
    expect((await run()).output).toContain("malformed case line");
    await write("in.csv", `${header}1,too,few`);
    expect((await run("--skip-invalid")).output).toContain("expected 6 fields");
    await write("map.json", "{}");
    expect((await run()).output).toContain("Invalid map");
    await write("map.json", "{");
    expect((await run()).output).toContain("not valid JSON");
  });

  it("never reassigns a sealed first import if the development file is missing", async () => {
    await write("in.csv", recentFirst);
    await run();
    const sealed = await read("holdout.jsonl");
    const result = await run("--cases", path("missing.jsonl"), "--holdout-share", "0", "--preview");
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("holdout already exists");
    expect(result.output).not.toContain("SEALED");
    expect(await read("holdout.jsonl")).toBe(sealed);
  });

  it("refuses an existing sealed file as a development file, even in preview", async () => {
    await write("in.csv", recentFirst);
    await run();
    const result = await run(
      "--cases",
      path("holdout.jsonl"),
      "--holdout",
      path("other.jsonl"),
      "--preview",
    );
    expect(result.exitCode).toBe(2);
    expect(result.output).not.toContain("SEALED");
    expect(result.output).toContain("wrong side");
  });
});
