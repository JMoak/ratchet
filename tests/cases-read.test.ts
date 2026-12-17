import { describe, expect, it } from "vitest";
import { exportFormat, readExport, select, selectorPath } from "../src/cases/read.ts";

describe("CSV records", () => {
  it("keeps commas, doubled quotes, embedded CRLF and LF and trailing empty cells", () => {
    const t = readExport(
      '\uFEFF\r\nid,"quoted,key",tail\r\n1,"a,""b""\r\nc\nd",\r\n\n2,,z\n',
      "csv",
    );
    expect(t.columns).toEqual(["id", "quoted,key", "tail"]);
    expect(t.rows).toEqual([
      { line: 3, values: { id: "1", "quoted,key": 'a,"b"\r\nc\nd', tail: "" } },
      { line: 7, values: { id: "2", "quoted,key": "", tail: "z" } },
    ]);
  });

  it("distinguishes an explicitly empty field from a blank line, with or without final LF", () => {
    expect(readExport('name\n\n""\n\n alice ', "csv").rows).toEqual([
      { line: 3, values: { name: "" } },
      { line: 5, values: { name: " alice " } },
    ]);
    expect(readExport("a,b\n", "csv").rows).toEqual([]);
  });

  it.each([
    ["", /missing CSV header/],
    ["\n\r\n", /header/],
    ["a,,c", /empty header.*2/],
    ['"a",a\nb,c', /duplicate header "a"/],
    ["a,  ", /empty header/],
    ['a,b\n"x\ny",2\nz', /line 4: expected 2 fields, got 1/],
    ["a,b\n1,2,3", /line 2: expected 2 fields, got 3/],
    ['a,b\n1,"unclosed\nnext', /line 2: unterminated/],
    ['a\n"quoted"more', /line 2: unexpected/],
    ['a\nhel"lo', /line 2: quote/],
    ["a\rb", /line 1: expected CRLF or LF/],
  ])("rejects malformed CSV %j", (body, reason) => {
    expect(() => readExport(body, "csv")).toThrow(reason);
  });
});

describe("JSON Lines and selectors", () => {
  it("uses the union of own keys, resolves array indices and unescapes pointer tokens once", () => {
    const table = readExport(
      '\uFEFF{"id":1}\r\n{"x/y":{"~":[null,{"~1":false}]},"__proto__":"ok","":42}\n',
      "jsonl",
    );
    expect(table.columns).toEqual(["id", "x/y", "__proto__", ""]);
    const row = table.rows[1];
    if (!row) throw new Error("missing row");
    const read = (s: string) => select(row, selectorPath("jsonl", s));
    expect(read("/x~1y/~0/1/~01")).toBe(false);
    expect(read("/x~1y/~0/0")).toBeNull();
    expect(read("/x~1y/~0/01")).toBeUndefined();
    expect(read("/x~1y/~0/length")).toBeUndefined();
    expect(read("/x~1y/~0/0/x")).toBeUndefined();
    expect(read("/")).toBe(42);
    expect(read("__proto__")).toBe("ok");
    expect(read("constructor")).toBeUndefined();
    expect(() => read("/bad~2")).toThrow(/JSON Pointer/);
  });

  it("takes a slash literally in CSV", () => {
    const [row] = readExport("/a/b,__proto__\nx,y", "csv").rows;
    if (!row) throw new Error("missing row");
    expect(select(row, selectorPath("csv", "/a/b"))).toBe("x");
    expect(select(row, ["__proto__"])).toBe("y");
  });

  it.each(["[1]", "42", "null", '"x"', "true", "{", ""])("rejects non-object line %j", (line) => {
    expect(() => readExport(`{}\r\n${line}\n{}\n`, "jsonl")).toThrow(
      /line 2: expected a JSON object/,
    );
  });

  it("requires a known extension or an explicit format", () => {
    expect(exportFormat("dir/rows.CSV")).toBe("csv");
    expect(exportFormat("rows.ndjson")).toBe("jsonl");
    expect(exportFormat("rows.jsonl")).toBe("jsonl");
    expect(exportFormat("rows.csv", "jsonl")).toBe("jsonl");
    expect(() => exportFormat("rows.txt")).toThrow(/--format/);
    expect(() => exportFormat("rows.csv", "tsv")).toThrow(/--format/);
  });
});
