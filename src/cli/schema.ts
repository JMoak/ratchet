/**
 * `ratchet schema <case|map|gate>`: print the JSON Schema of one of the three files, so an agent
 * drafting a map or a gate file has the contract as data and never has to read TypeScript to
 * write a file the strict parsers accept.
 */

import { jsonSchema, SCHEMA_NAMES, type SchemaName } from "../cases/schema.ts";
import { CliError, parseArgs } from "./args.ts";
import { type CommandResult, runCommand } from "./common.ts";

export const SCHEMA_USAGE = `Usage: ratchet schema <case|map|gate>

Print the JSON Schema (2020-12) of one of the files that describe a decision.

  case   One line of cases.jsonl: a snapshot, an answer or an observation.
  map    map.json: how an export's columns become cases, and how its answers were given.
  gate   gate.json: the question, what a model is shown, floors, policy, promise and plan.

The schema states what a schema can. ratchet ingest and ratchet validate remain the
check: they also refuse what spans fields, such as a floor on an entry that does not exist.

Exit codes: 0 ok, 2 usage error.
`;

const isSchemaName = (x: string): x is SchemaName =>
  (SCHEMA_NAMES as readonly string[]).includes(x);

/** Print one schema as indented JSON. */
export function schema(argv: readonly string[]): Promise<CommandResult> {
  return runCommand("schema", async () => {
    const p = parseArgs(argv, { booleans: ["help"] }, "schema");
    if (p.booleans.has("help")) return { exitCode: 0, output: SCHEMA_USAGE };
    const [name, ...extra] = p.positionals;
    if (name === undefined) throw new CliError("missing <case|map|gate>", "schema");
    if (extra.length > 0) throw new CliError(`unexpected argument "${extra[0]}"`, "schema");
    if (!isSchemaName(name)) {
      throw new CliError(`no schema named "${name}"; use case, map or gate`, "schema");
    }
    return { exitCode: 0, output: `${JSON.stringify(jsonSchema(name), null, 2)}\n` };
  });
}
