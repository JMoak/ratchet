import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { CASE_SCHEMA, type CaseEvent, parseCaseEvent, serializeCase } from "../src/cases/case.ts";
import { GATE_SCHEMA, type GateFile, MAP_SCHEMA, type MapFile } from "../src/cases/files.ts";
import { parseGateFile } from "../src/cases/gatefile.ts";
import { applyMap, parseMapFile } from "../src/cases/map.ts";
import { profileExport, proposeRoles } from "../src/cases/profile.ts";
import { readExport } from "../src/cases/read.ts";
import {
  CASE_JSON_SCHEMA,
  GATE_JSON_SCHEMA,
  type JsonSchema,
  jsonSchema,
  MAP_JSON_SCHEMA,
  SCHEMA_NAMES,
} from "../src/cases/schema.ts";
import { scaffold } from "../src/cli/init.ts";
import { SCHEMA_USAGE, schema } from "../src/cli/schema.ts";

// ---------------------------------------------------------------------------
// A checker for the subset of JSON Schema 2020-12 the three schemas use. It throws on a keyword
// it does not know, so a schema that grows past the subset fails here instead of being half
// checked.
// ---------------------------------------------------------------------------

const ANNOTATIONS = new Set(["$schema", "$id", "title", "description", "$defs"]);

const typeOf = (v: unknown): string =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
const isType = (v: unknown, t: string): boolean =>
  t === "integer" ? typeof v === "number" && Number.isInteger(v) : typeOf(v) === t;

function check(node: JsonSchema, value: unknown, root: JsonSchema, at = "$"): string[] {
  const errors: string[] = [];
  const fail = (why: string): void => {
    errors.push(`${at}: ${why}`);
  };
  const sub = (s: unknown, v: unknown, where = at): string[] =>
    check(s as JsonSchema, v, root, where);
  const object =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  for (const [keyword, arg] of Object.entries(node)) {
    if (ANNOTATIONS.has(keyword)) continue;
    switch (keyword) {
      case "$ref": {
        const name = /^#\/\$defs\/(\w+)$/.exec(arg as string)?.[1];
        const target = (root.$defs as Record<string, JsonSchema> | undefined)?.[name ?? ""];
        if (target === undefined) throw new Error(`unresolved $ref ${String(arg)}`);
        errors.push(...sub(target, value));
        break;
      }
      case "type": {
        const types = Array.isArray(arg) ? (arg as string[]) : [arg as string];
        if (!types.some((t) => isType(value, t))) fail(`expected ${types.join(" or ")}`);
        break;
      }
      case "const":
        if (!isDeepStrictEqual(value, arg)) fail(`expected ${JSON.stringify(arg)}`);
        break;
      case "enum":
        if (!(arg as unknown[]).some((x) => isDeepStrictEqual(x, value))) fail("not in enum");
        break;
      case "properties":
        if (object === undefined) break;
        for (const [k, s] of Object.entries(arg as Record<string, unknown>)) {
          if (Object.hasOwn(object, k)) errors.push(...sub(s, object[k], `${at}.${k}`));
        }
        break;
      case "required":
        if (object === undefined) break;
        for (const k of arg as string[]) if (!Object.hasOwn(object, k)) fail(`missing ${k}`);
        break;
      case "additionalProperties": {
        if (object === undefined) break;
        const named = Object.keys((node.properties ?? {}) as object);
        for (const [k, v] of Object.entries(object)) {
          if (named.includes(k)) continue;
          if (arg === false) fail(`unexpected ${k}`);
          else if (arg !== true) errors.push(...sub(arg, v, `${at}.${k}`));
        }
        break;
      }
      case "propertyNames":
        if (object === undefined) break;
        for (const k of Object.keys(object)) errors.push(...sub(arg, k, `${at} key ${k}`));
        break;
      case "minProperties":
        if (object !== undefined && Object.keys(object).length < (arg as number)) fail("too few");
        break;
      case "items":
        if (!Array.isArray(value)) break;
        for (const [i, v] of value.entries()) errors.push(...sub(arg, v, `${at}[${i}]`));
        break;
      case "minItems":
        if (Array.isArray(value) && value.length < (arg as number)) fail("too few items");
        break;
      case "maxItems":
        if (Array.isArray(value) && value.length > (arg as number)) fail("too many items");
        break;
      case "uniqueItems":
        if (
          arg === true &&
          Array.isArray(value) &&
          value.some((v, i) => value.findIndex((x) => isDeepStrictEqual(x, v)) !== i)
        ) {
          fail("repeated item");
        }
        break;
      case "minLength":
        if (typeof value === "string" && value.length < (arg as number)) fail("too short");
        break;
      case "pattern":
        if (typeof value === "string" && !new RegExp(arg as string, "u").test(value)) {
          fail(`does not match ${String(arg)}`);
        }
        break;
      case "minimum":
        if (typeof value === "number" && value < (arg as number)) fail("below minimum");
        break;
      case "maximum":
        if (typeof value === "number" && value > (arg as number)) fail("above maximum");
        break;
      case "exclusiveMinimum":
        if (typeof value === "number" && value <= (arg as number)) fail("not above minimum");
        break;
      case "exclusiveMaximum":
        if (typeof value === "number" && value >= (arg as number)) fail("not below maximum");
        break;
      case "allOf":
        for (const s of arg as unknown[]) errors.push(...sub(s, value));
        break;
      case "anyOf":
        if (!(arg as unknown[]).some((s) => sub(s, value).length === 0)) fail("matches no branch");
        break;
      case "oneOf": {
        const matched = (arg as unknown[]).filter((s) => sub(s, value).length === 0).length;
        if (matched !== 1) fail(`matches ${matched} branches, not one`);
        break;
      }
      case "not":
        if (sub(arg, value).length === 0) fail("matches what it must not");
        break;
      default:
        throw new Error(`the checker does not know the keyword "${keyword}" (${at})`);
    }
  }
  return errors;
}

const satisfies = (s: JsonSchema, value: unknown): string[] => check(s, value, s);
const accepts = (parse: (v: unknown) => unknown, value: unknown): boolean => {
  try {
    parse(value);
    return true;
  } catch {
    return false;
  }
};

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
type Json = Record<string, unknown>;
/** A copy with the value at a path replaced, or removed when `value` is `DROP`. */
const DROP = Symbol("drop");
function at(base: unknown, path: readonly (string | number)[], value: unknown): unknown {
  const copy = clone(base) as Json;
  let node: Json = copy;
  for (const key of path.slice(0, -1)) node = node[key as string] as Json;
  const last = path.at(-1) as string;
  if (value === DROP) delete node[last];
  else node[last] = value;
  return copy;
}

const exampleMap = JSON.parse(readFileSync("examples/cases/map.json", "utf8")) as MapFile;
const exampleGate = JSON.parse(readFileSync("examples/cases/gate.json", "utf8")) as GateFile;
const refunds = readExport(readFileSync("examples/cases/refunds.csv", "utf8"), "csv");
const exampleCases = applyMap(refunds, exampleMap).events.map(
  (e) => JSON.parse(serializeCase(e)) as Json,
);
const first = (kind: CaseEvent["kind"]): Json => exampleCases.find((e) => e.kind === kind) as Json;

describe("the three schemas", () => {
  it("are 2020-12 schemas titled with the format they describe", () => {
    expect(SCHEMA_NAMES).toEqual(["case", "map", "gate"]);
    for (const [name, title] of [
      ["case", CASE_SCHEMA],
      ["map", MAP_SCHEMA],
      ["gate", GATE_SCHEMA],
    ] as const) {
      const s = jsonSchema(name);
      expect(s.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      expect(s.title).toBe(title);
      expect(typeof s.description).toBe("string");
      // Data, with nothing a JSON printer would drop.
      expect(clone(s)).toEqual(s);
    }
  });

  it("accept the examples the strict parsers accept", () => {
    expect(accepts(parseMapFile, exampleMap)).toBe(true);
    expect(satisfies(MAP_JSON_SCHEMA, exampleMap)).toEqual([]);
    expect(accepts(parseGateFile, exampleGate)).toBe(true);
    expect(satisfies(GATE_JSON_SCHEMA, exampleGate)).toEqual([]);
    expect(exampleCases.length).toBeGreaterThan(1500);
    expect(new Set(exampleCases.map((e) => e.kind))).toEqual(
      new Set(["snapshot", "answer", "observation"]),
    );
    for (const event of exampleCases) {
      expect(accepts(parseCaseEvent, event)).toBe(true);
      expect(satisfies(CASE_JSON_SCHEMA, event)).toEqual([]);
    }
  });

  it("accept what ratchet init writes: a draft with unsorted values and a placeholder", () => {
    const made = scaffold(profileExport(refunds), proposeRoles(refunds), {
      task: "refunds",
      source: "refunds.csv",
    });
    expect(satisfies(MAP_JSON_SCHEMA, clone(made.map))).toEqual([]);
    expect(satisfies(GATE_JSON_SCHEMA, clone(made.gate))).toEqual([]);
  });

  const validMaps: [string, unknown][] = [
    [
      "no answer, no time, no group",
      { schema: MAP_SCHEMA, task: "t", id: "id", selection: { kind: "unknown" }, input: {} },
    ],
    [
      "values empty while a draft lists unsorted ones",
      at(at(exampleMap, ["answer", "values"], {}), ["answer", "unsorted"], ["approved", ""]),
    ],
    [
      "an empty skip and an empty person list",
      at(at(exampleMap, ["answer", "skip"], []), ["answer", "by", "person"], []),
    ],
    [
      "option names as truths and a note",
      at(
        at(exampleMap, ["answer", "values"], { approved: "ship", "": "hold" }),
        ["answer", "note"],
        "agent_note",
      ),
    ],
    [
      "an observation with its time",
      at(
        exampleMap,
        ["observations"],
        [{ property: "reversed", from: "reversed", type: "boolean", at: "decided_at" }],
      ),
    ],
    [
      "a pointer selector and a named source",
      at(at(exampleMap, ["group"], "/customer/id"), ["answer", "source"], "desk:agent:tier-2:eu"),
    ],
    [
      "exposed true, route review, population stated",
      at(
        at(at(exampleMap, ["answer", "exposed"], true), ["answer", "route"], "review"),
        ["selection"],
        { kind: "targeted", population: "Escalations" },
      ),
    ],
  ];
  const band = {
    name: "b",
    as: "digest",
    op: "band",
    from: "amount",
    bands: [{ upTo: 1, label: "low" }],
    above: "high",
  };
  const floor = (when: unknown) => [
    { id: "f", on: "plan", when, action: "refuse", why: "A rule." },
  ];
  const validGates: [string, unknown][] = [
    [
      "the smallest gate",
      {
        schema: GATE_SCHEMA,
        id: "g",
        task: "t",
        question: { kind: "judge", id: "q", prompt: "Approve?" },
        state: { entries: [{ name: "plan", as: "field", from: "plan" }] },
        floors: [],
        reversible: false,
        policy: { actAbove: 1 },
        promise: 0.9,
      },
    ],
    [
      "a pick with criteria",
      at(exampleGate, ["question"], {
        kind: "pick",
        id: "q",
        prompt: "Which?",
        options: ["a", "b"],
        criteria: { a: "The first." },
      }),
    ],
    [
      "a rate",
      at(exampleGate, ["question"], {
        kind: "rate",
        id: "q",
        prompt: "How bad?",
        levels: ["low", "high"],
      }),
    ],
    [
      "a judge with criteria and a prompt of several lines",
      at(exampleGate, ["question"], {
        kind: "judge",
        id: "q",
        prompt: "Approve?\nThe policy:\n- at most 30 days",
        criteria: { yes: "Eligible.", no: "Not." },
      }),
    ],
    [
      "every kind of entry",
      at(
        at(exampleGate, ["floors"], []),
        ["state", "entries"],
        [
          { name: "plan", as: "field", from: "plan" },
          { name: "raw", as: "field", from: "amount", asWritten: "The policy quotes the amount." },
          { name: "text", as: "untrusted", from: "reason" },
          band,
          {
            name: "c",
            as: "digest",
            op: "compare",
            from: "amount",
            limit: { from: "prior_refunds" },
          },
          { name: "d", as: "digest", op: "days", from: "purchased_at", to: "requested_at" },
          { name: "p", as: "digest", op: "present", from: "reason" },
          { name: "s", as: "digest", op: "same", from: "plan", to: "currency" },
        ],
      ),
    ],
    [
      "a floor on equality with null",
      at(exampleGate, ["floors"], floor({ op: "ne", value: null })),
    ],
    [
      "a floor on membership",
      at(exampleGate, ["floors"], floor({ op: "in", values: ["free", 1, true, null] })),
    ],
    ["a floor on a missing value", at(exampleGate, ["floors"], floor({ op: "missing" }))],
    [
      "a floor on a pattern",
      at(exampleGate, ["floors"], floor({ op: "matches", pattern: "^fr", flags: "i" })),
    ],
    [
      "a plan, label sources and both bars",
      at(
        at(
          at(exampleGate, ["plan"], {
            confidence: 0.9,
            maxErrors: 1,
            maxPerGroup: 2,
            adjudication: "confirm-wrong",
          }),
          ["labels"],
          { sources: ["blind"] },
        ),
        ["policy"],
        { actAbove: 0.9, refuseBelow: 0.1, goIsYes: false },
      ),
    ],
    ["a title", at(exampleGate, ["state", "title"], "Refund request")],
  ];
  const validCases: [string, unknown][] = [
    [
      "an undated snapshot with no group",
      {
        schema: CASE_SCHEMA,
        kind: "snapshot",
        task: "t",
        id: "1",
        at: null,
        input: {},
        selection: { kind: "unknown" },
      },
    ],
    [
      "a snapshot with every kind of value",
      {
        schema: CASE_SCHEMA,
        kind: "snapshot",
        task: "t",
        id: "1",
        at: "2026-03-01",
        group: "g",
        split: "holdout",
        input: { a: "x", b: 1.5, c: true, d: null },
        selection: { kind: "census", population: "All" },
      },
    ],
    [
      "an answer naming an option, with a note",
      {
        schema: CASE_SCHEMA,
        kind: "answer",
        task: "t",
        id: "1",
        at: "2026-03-01T10:00:00+01:00",
        truth: "ship",
        source: "desk:agent:ana",
        route: "review",
        exposed: "unknown",
        note: "",
      },
    ],
    [
      "an observation with no value",
      {
        schema: CASE_SCHEMA,
        kind: "observation",
        task: "t",
        id: "1",
        at: null,
        property: "ci",
        value: null,
        source: "export",
      },
    ],
  ];

  it("accept every variation the parsers accept", () => {
    for (const [name, value] of validMaps) {
      expect(accepts(parseMapFile, value), name).toBe(true);
      expect(satisfies(MAP_JSON_SCHEMA, value), name).toEqual([]);
    }
    for (const [name, value] of validGates) {
      expect(accepts(parseGateFile, value), name).toBe(true);
      expect(satisfies(GATE_JSON_SCHEMA, value), name).toEqual([]);
    }
    for (const [name, value] of validCases) {
      expect(accepts(parseCaseEvent, value), name).toBe(true);
      expect(satisfies(CASE_JSON_SCHEMA, value), name).toEqual([]);
    }
  });

  it("refuse the map mutations the parser refuses", () => {
    const mutations: [string, unknown][] = [
      ["a key nobody defined", { ...exampleMap, trust: "census" }],
      ["another schema", at(exampleMap, ["schema"], "ratchet.map/2")],
      ["no id", at(exampleMap, ["id"], DROP)],
      ["a blank task", at(exampleMap, ["task"], " ")],
      ["an id that spans lines", at(exampleMap, ["id"], "a\nb")],
      ["a selection kind that is not one", at(exampleMap, ["selection", "kind"], "all")],
      ["a selection claiming more", at(exampleMap, ["selection", "size"], 600)],
      ["an input type that is not one", at(exampleMap, ["input", "amount", "type"], "integer")],
      ["an input with no column", at(exampleMap, ["input", "amount", "from"], DROP)],
      ["an input with a default", at(exampleMap, ["input", "amount", "default"], 0)],
      ["exposed as a word", at(exampleMap, ["answer", "exposed"], "no")],
      ["a route that is not one", at(exampleMap, ["answer", "route"], "manual")],
      ["a source with no kind", at(exampleMap, ["answer", "source"], "desk")],
      ["a source with an empty kind", at(exampleMap, ["answer", "source"], "desk:")],
      ["no values", at(exampleMap, ["answer", "values"], DROP)],
      ["empty values and nothing unsorted", at(exampleMap, ["answer", "values"], {})],
      ["a padded value", at(exampleMap, ["answer", "values"], { " approved": true })],
      ["a blank truth", at(exampleMap, ["answer", "values"], { approved: "  " })],
      ["a numeric truth", at(exampleMap, ["answer", "values"], { approved: 1 })],
      ["a value skipped twice", at(exampleMap, ["answer", "skip"], ["x", "x"])],
      ["a padded skip", at(exampleMap, ["answer", "skip"], [" x"])],
      ["an unsorted list that is not one", at(exampleMap, ["answer", "unsorted"], "escalated")],
      ["an empty person", at(exampleMap, ["answer", "by", "person"], [""])],
      ["a decider with no people listed", at(exampleMap, ["answer", "by", "person"], DROP)],
      ["an answer naming its own trust", at(exampleMap, ["answer", "trust"], "blind")],
      ["observations as an object", at(exampleMap, ["observations"], {})],
      ["an observation type that is not one", at(exampleMap, ["observations", 0, "type"], "json")],
      ["an observation with no name", at(exampleMap, ["observations", 0, "property"], DROP)],
    ];
    for (const [name, value] of mutations) {
      expect(accepts(parseMapFile, value), name).toBe(false);
      expect(satisfies(MAP_JSON_SCHEMA, value), name).not.toEqual([]);
    }
  });

  it("refuse the gate mutations the parser refuses", () => {
    // Without its floors, so that the mutated entry is the only thing wrong with the file.
    const entry = (e: unknown) => at(at(exampleGate, ["floors"], []), ["state", "entries"], [e]);
    const question = (q: unknown) => at(exampleGate, ["question"], q);
    const mutations: [string, unknown][] = [
      ["a mode", { ...exampleGate, mode: "enforce" }],
      ["a bypass", { ...exampleGate, bypass: [] }],
      ["its own evidence", { ...exampleGate, support: 250 }],
      ["no floors", at(exampleGate, ["floors"], DROP)],
      ["no reversible", at(exampleGate, ["reversible"], DROP)],
      ["reversible as a word", at(exampleGate, ["reversible"], "yes")],
      ["a promise of 1", at(exampleGate, ["promise"], 1)],
      ["a promise of 0", at(exampleGate, ["promise"], 0)],
      ["an act bar above 1", at(exampleGate, ["policy", "actAbove"], 1.5)],
      ["no act bar", at(exampleGate, ["policy"], {})],
      ["a refuse bar below 0", at(exampleGate, ["policy", "refuseBelow"], -0.1)],
      ["a policy with a cost", at(exampleGate, ["policy", "costWrongAct"], 50)],
      ["a reserved id", at(exampleGate, ["id"], "adhoc:x")],
      ["a question kind that is not one", question({ kind: "essay", id: "q", prompt: "Why?" })],
      ["a blank prompt", question({ kind: "judge", id: "q", prompt: "   " })],
      [
        "a judge with options",
        question({ kind: "judge", id: "q", prompt: "P?", options: ["a", "b"] }),
      ],
      [
        "a judge criterion for maybe",
        question({ kind: "judge", id: "q", prompt: "P?", criteria: { maybe: "x" } }),
      ],
      ["a pick with one option", question({ kind: "pick", id: "q", prompt: "P?", options: ["a"] })],
      [
        "a pick with an option twice",
        question({ kind: "pick", id: "q", prompt: "P?", options: ["a", "a"] }),
      ],
      [
        "a rate with criteria",
        question({ kind: "rate", id: "q", prompt: "P?", levels: ["a", "b"], criteria: {} }),
      ],
      ["a rate with one level", question({ kind: "rate", id: "q", prompt: "P?", levels: ["a"] })],
      ["no entries", at(exampleGate, ["state", "entries"], [])],
      ["an entry shown raw", entry({ name: "a", as: "raw", from: "amount" })],
      ["a field with a cut", entry({ name: "a", as: "field", from: "plan", maxChars: 5 })],
      ["a negative cut", entry({ name: "a", as: "untrusted", from: "reason", maxChars: -1 })],
      ["a fractional cut", entry({ name: "a", as: "untrusted", from: "reason", maxChars: 1.5 })],
      ["a band with no label above", entry({ ...band, above: undefined })],
      ["a band with no bands", entry({ ...band, bands: [] })],
      ["a band limit as text", entry({ ...band, bands: [{ upTo: "1", label: "low" }] })],
      [
        "a compare with no limit",
        entry({ name: "c", as: "digest", op: "compare", from: "amount" }),
      ],
      [
        "a compare limit that is an expression",
        entry({
          name: "c",
          as: "digest",
          op: "compare",
          from: "amount",
          limit: { from: "a", times: 2 },
        }),
      ],
      [
        "a day count with one end",
        entry({ name: "d", as: "digest", op: "days", from: "purchased_at" }),
      ],
      [
        "a negative window",
        entry({ name: "d", as: "digest", op: "days", from: "a", to: "b", window: -1 }),
      ],
      [
        "a digest that is not one",
        entry({ name: "r", as: "digest", op: "ratio", from: "a", to: "b" }),
      ],
      ["a floor that acts", at(exampleGate, ["floors", 0, "action"], "act")],
      ["a floor with no reason", at(exampleGate, ["floors", 0, "why"], DROP)],
      [
        "a floor predicate that is not one",
        at(exampleGate, ["floors", 0, "when"], { op: "regex", value: "x" }),
      ],
      ["an equality with nothing to equal", at(exampleGate, ["floors", 0, "when"], { op: "eq" })],
      [
        "a numeric test against text",
        at(exampleGate, ["floors", 0, "when"], { op: "gt", value: "5" }),
      ],
      ["membership of nothing", at(exampleGate, ["floors", 0, "when"], { op: "in", values: [] })],
      [
        "a global pattern",
        at(exampleGate, ["floors", 0, "when"], { op: "matches", pattern: "x", flags: "g" }),
      ],
      [
        "a missing test with a value",
        at(exampleGate, ["floors", 0, "when"], { op: "missing", value: 1 }),
      ],
      ["no acts per group", at(exampleGate, ["plan"], { maxPerGroup: 0 })],
      ["a confidence of 1", at(exampleGate, ["plan"], { confidence: 1 })],
      [
        "an adjudication rule that is not one",
        at(exampleGate, ["plan"], { adjudication: "majority" }),
      ],
      ["a plan with a target", at(exampleGate, ["plan"], { target: 0.5 })],
      [
        "label sources widened to assisted answers",
        at(exampleGate, ["labels"], { sources: ["moment"] }),
      ],
      ["no label sources", at(exampleGate, ["labels"], { sources: [] })],
      ["a model that spans lines", at(exampleGate, ["model"], "a\nb")],
      ["notes that are not text", at(exampleGate, ["notes"], 5)],
    ];
    for (const [name, value] of mutations) {
      expect(accepts(parseGateFile, value), name).toBe(false);
      expect(satisfies(GATE_JSON_SCHEMA, clone(value)), name).not.toEqual([]);
    }
  });

  it("refuse the case mutations the parser refuses", () => {
    const snapshot = first("snapshot");
    const answer = first("answer");
    const observation = first("observation");
    const mutations: [string, unknown][] = [
      ["a snapshot carrying a verdict", { ...snapshot, verdict: "act" }],
      ["a split that is not one", at(snapshot, ["split"], "test")],
      ["a date in words", at(snapshot, ["at"], "March 1 2026")],
      ["a time with no zone", at(snapshot, ["at"], "2026-03-01T10:00:00")],
      ["no time at all", at(snapshot, ["at"], DROP)],
      ["a nested input", at(snapshot, ["input"], { a: { b: 1 } })],
      ["an input list", at(snapshot, ["input"], [1])],
      ["a selection kind that is not one", at(snapshot, ["selection", "kind"], "all")],
      ["an empty group", at(snapshot, ["group"], "")],
      ["another schema", at(snapshot, ["schema"], "ratchet.case/2")],
      ["a kind that is not one", at(snapshot, ["kind"], "label")],
      ["a numeric id", at(snapshot, ["id"], 5)],
      ["a route that is not one", at(answer, ["route"], "guess")],
      ["exposed as a word", at(answer, ["exposed"], "yes")],
      ["an empty truth", at(answer, ["truth"], "")],
      ["a numeric truth", at(answer, ["truth"], 1)],
      ["a source with no kind", at(answer, ["source"], "desk")],
      ["a note that is not text", at(answer, ["note"], 5)],
      ["an answer naming its own trust", { ...answer, trust: "blind" }],
      ["an answer with no route", at(answer, ["route"], DROP)],
      ["an observation holding an object", at(observation, ["value"], { a: 1 })],
      ["an observation with no name", at(observation, ["property"], "")],
      ["an observation with no source", at(observation, ["source"], DROP)],
      ["an observation called a label", { ...observation, label: true }],
    ];
    for (const [name, value] of mutations) {
      expect(accepts(parseCaseEvent, value), name).toBe(false);
      expect(satisfies(CASE_JSON_SCHEMA, value), name).not.toEqual([]);
    }
  });

  it("leave to the parsers what spans fields, as their descriptions say", () => {
    const spanning: [string, (v: unknown) => unknown, JsonSchema, unknown][] = [
      [
        "a floor on an entry that does not exist",
        parseGateFile,
        GATE_JSON_SCHEMA,
        at(exampleGate, ["floors", 0, "on"], "nowhere"),
      ],
      [
        "a refuse bar above the act bar",
        parseGateFile,
        GATE_JSON_SCHEMA,
        at(exampleGate, ["policy"], { actAbove: 0.5, refuseBelow: 0.9 }),
      ],
      [
        "a value both sorted and skipped",
        parseMapFile,
        MAP_JSON_SCHEMA,
        at(exampleMap, ["answer", "skip"], ["approved"]),
      ],
      [
        "an input reading the answer column",
        parseMapFile,
        MAP_JSON_SCHEMA,
        at(exampleMap, ["input", "leak"], { from: "decision", type: "string" }),
      ],
      [
        "a day that does not exist",
        parseCaseEvent,
        CASE_JSON_SCHEMA,
        at(first("snapshot"), ["at"], "2026-13-45"),
      ],
    ];
    for (const [name, parse, s, value] of spanning) {
      expect(accepts(parse, value), name).toBe(false);
      expect(satisfies(s, value), name).toEqual([]);
    }
    expect(String(MAP_JSON_SCHEMA.description)).toContain("can never also be an input");
  });
});

describe("ratchet schema", () => {
  it("prints each schema as JSON", async () => {
    for (const name of SCHEMA_NAMES) {
      const result = await schema([name]);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.output)).toEqual(clone(jsonSchema(name)));
      expect(result.output.endsWith("}\n")).toBe(true);
    }
    expect(JSON.parse((await schema(["gate"])).output).title).toBe(GATE_SCHEMA);
  });

  it("turns a missing or unknown name into a usage error", async () => {
    expect(await schema(["--help"])).toEqual({ exitCode: 0, output: SCHEMA_USAGE });
    for (const [args, message] of [
      [[], "missing <case|map|gate>"],
      [["ledger"], 'no schema named "ledger"'],
      [["map", "gate"], 'unexpected argument "gate"'],
      [["map", "--json"], "unknown flag --json"],
    ] as const) {
      const result = await schema(args);
      expect(result.exitCode).toBe(2);
      expect(result.output).toContain(message);
      expect(result.output).toContain("ratchet help schema");
    }
  });
});
