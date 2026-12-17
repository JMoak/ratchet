/**
 * Where the cases commands find their files. One decision lives in one directory by convention
 * (`map.json`, `gate.json`, `cases.jsonl`, `holdout.jsonl`, `ledger.jsonl`, `gate.lock.json`), so
 * `--dir` is the only flag most invocations need; each file also has a flag of its own that
 * overrides it.
 *
 * The sealed holdout is a file of its own, not a marked subset of `cases.jsonl`, so that "never
 * read the holdout before a freeze" is a rule about one path: a person can check it, and an
 * agent's harness can deny it.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CliError, type Parsed } from "./args.ts";

export const WORKDIR_FILES = {
  map: "map.json",
  gate: "gate.json",
  cases: "cases.jsonl",
  holdout: "holdout.jsonl",
  ledger: "ledger.jsonl",
  lock: "gate.lock.json",
} as const;

export type WorkdirFile = keyof typeof WORKDIR_FILES;

/** The value flags a command adds to its `ArgSpec` for the files it reads: `dir` plus each name. */
export const workdirFlags = (...files: readonly WorkdirFile[]): string[] => ["dir", ...files];

/** The path of one file: its own flag if given, else its conventional name under `--dir`. */
export function workdirPath(p: Parsed, file: WorkdirFile, command: string): string {
  const path = optionalWorkdirPath(p, file);
  if (path === undefined) {
    throw new CliError(`--${file} <path> or --dir <dir> is required`, command);
  }
  return path;
}

/** As `workdirPath`, or undefined when neither the file's flag nor `--dir` was given. */
export function optionalWorkdirPath(p: Parsed, file: WorkdirFile): string | undefined {
  const explicit = p.values.get(file);
  if (explicit !== undefined) return explicit;
  const dir = p.values.get("dir");
  return dir === undefined ? undefined : join(dir, WORKDIR_FILES[file]);
}

/** Read a text file, or fail as a usage error that names what was being read. */
export async function readTextFile(path: string, what: string, command: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    throw new CliError(`${what} not found or unreadable: ${path}`, command);
  }
}

/** Read and parse a JSON file. The caller validates the shape. */
export async function readJsonFile(path: string, what: string, command: string): Promise<unknown> {
  const text = await readTextFile(path, what, command);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CliError(`${what} is not valid JSON: ${path}`, command);
  }
}
