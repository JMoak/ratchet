/** An export in memory. Keep physical line numbers even when one record spans several lines. */
import { extname } from "node:path";
import { CaseError } from "./case.ts";
import type { Selector } from "./files.ts";

export type ExportFormat = "csv" | "jsonl";

export interface ExportRow {
  readonly line: number;
  readonly values: Readonly<Record<string, unknown>>;
}

export interface ExportTable {
  readonly format: ExportFormat;
  /** CSV headers, or the union of JSON objects' own top-level keys in first-seen order. */
  readonly columns: readonly string[];
  readonly rows: readonly ExportRow[];
}

export function exportFormat(path: string, explicit?: string): ExportFormat {
  if (explicit === "csv" || explicit === "jsonl") return explicit;
  if (explicit !== undefined) throw new CaseError("--format must be csv or jsonl");
  switch (extname(path).toLowerCase()) {
    case ".csv":
      return "csv";
    case ".jsonl":
    case ".ndjson":
      return "jsonl";
    default:
      throw new CaseError("unknown export extension, specify --format csv or --format jsonl");
  }
}

export function readExport(text: string, format: ExportFormat): ExportTable {
  const body = text.replace(/^\uFEFF/, "");
  return format === "csv" ? csv(body) : jsonl(body);
}

function jsonl(text: string): ExportTable {
  const rows: ExportRow[] = [];
  const columns = new Set<string>();
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  for (const [i, line] of lines.entries()) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new CaseError(`line ${i + 1}: expected a JSON object, invalid JSON`);
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new CaseError(`line ${i + 1}: expected a JSON object`);
    }
    for (const key of Object.keys(value)) columns.add(key);
    rows.push({ line: i + 1, values: value as Record<string, unknown> });
  }
  return { format: "jsonl", columns: [...columns], rows };
}

function csv(text: string): ExportTable {
  const rows: ExportRow[] = [];
  let columns: string[] | undefined;
  let line = 1;
  let i = 0;
  // Consume a complete field before looking for the next delimiter. In a quoted field even
  // CRLF is data (RFC 4180), and must survive the round trip through a case.
  function field(): string {
    if (text[i] !== '"') {
      const start = i;
      while (i < text.length && !/[,\r\n]/.test(text.charAt(i))) {
        if (text[i] === '"') throw new CaseError(`line ${line}: quote in unquoted field`);
        i++;
      }
      return text.slice(start, i);
    }
    const start = ++i;
    const first = line;
    while (i < text.length) {
      const ch = text[i++];
      if (ch === "\n") line++;
      if (ch !== '"') continue;
      if (text[i] === '"') {
        i++;
        continue;
      }
      if (i < text.length && !/[,\r\n]/.test(text.charAt(i))) {
        throw new CaseError(`line ${line}: unexpected text after closing quote`);
      }
      return text.slice(start, i - 1).replaceAll('""', '"');
    }
    throw new CaseError(`line ${first}: unterminated quoted field`);
  }

  while (i < text.length) {
    const first = line;
    if (text[i] !== "\n" && text[i] !== "\r") {
      const cells = [field()];
      while (text[i] === ",") {
        i++;
        cells.push(field());
      }
      if (!columns) {
        const seen = new Set<string>();
        for (const [j, name] of cells.entries()) {
          if (!name.trim()) throw new CaseError(`line ${first}: empty header in column ${j + 1}`);
          if (seen.has(name)) {
            throw new CaseError(`line ${first}: duplicate header ${JSON.stringify(name)}`);
          }
          seen.add(name);
        }
        columns = cells;
      } else {
        if (cells.length !== columns.length) {
          throw new CaseError(
            `line ${first}: expected ${columns.length} fields, got ${cells.length}`,
          );
        }
        rows.push({
          line: first,
          values: Object.fromEntries(columns.map((key, j) => [key, cells[j]])),
        });
      }
    }
    if (i < text.length) {
      if (text[i] === "\r") i++;
      if (text[i] !== "\n") throw new CaseError(`line ${line}: expected CRLF or LF`);
      i++;
      line++;
    }
  }
  if (!columns) throw new CaseError("missing CSV header");
  return { format: "csv", columns, rows };
}

/** Decode once per selector. A CSV header beginning with a slash is still a literal header. */
export function selectorPath(format: ExportFormat, selector: Selector): string[] {
  if (format === "csv" || !selector.startsWith("/")) return [selector];
  if (/~(?![01])/.test(selector)) {
    throw new CaseError(`invalid JSON Pointer ${JSON.stringify(selector)}`);
  }
  return selector
    .slice(1)
    .split("/")
    .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"));
}

/** Missing is distinct from an explicit null when checking that the export has a column. */
export function select(row: ExportRow, path: readonly string[]): unknown {
  let value: unknown = row.values;
  for (const key of path) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    if (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}
