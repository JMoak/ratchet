/**
 * JSON Schemas for the three files of the cases path, as data beside the types they describe
 * (`case.ts`, `files.ts`), so an agent or an editor can write a valid file without reading
 * TypeScript. `ratchet schema <case|map|gate>` prints them.
 *
 * The strict parsers stay the authority (`parseCaseEvent`, `parseMapFile`, `parseGateFile`). A
 * schema is the part of each contract a schema can state: every file a parser accepts satisfies
 * its schema, and a file that satisfies the schema can still be refused for a rule that spans
 * fields (a floor naming an entry that does not exist, a value listed twice, band limits out of
 * order). Those rules are written into the descriptions. The schemas use a small subset of
 * JSON Schema 2020-12, which `tests/cli-schema.test.ts` checks them against.
 */

import { ANSWER_ROUTES, CASE_SCHEMA, SELECTION_KINDS } from "./case.ts";
import { COLUMN_TYPES, GATE_SCHEMA, MAP_SCHEMA, PLACEHOLDER } from "./files.ts";

export type JsonSchema = Readonly<Record<string, unknown>>;

const DIALECT = "https://json-schema.org/draft/2020-12/schema";

/** One line of text that is not blank: every Unicode line break is refused, as the parsers do. */
const LINE = {
  type: "string",
  pattern: "^(?=[\\s\\S]*\\S)[^\\r\\n\\u000b\\u000c\\u0085\\u2028\\u2029]*$",
} as const;
const line = (description: string) => ({ ...LINE, description });
const ref = (name: string) => ({ $ref: `#/$defs/${name}` });

/** Text with no space at either end; the second form also admits the empty string. */
const TRIMMED = { type: "string", pattern: "^\\S(?:[\\s\\S]*\\S)?$" } as const;
const TRIMMED_OR_EMPTY = { type: "string", pattern: "^(?:\\S(?:[\\s\\S]*\\S)?)?$" } as const;
const NOT_BLANK = { type: "string", pattern: "\\S" } as const;

const SCALAR = {
  description: "A flat value: text, a number, true or false, or null.",
  type: ["string", "number", "boolean", "null"],
} as const;

const SOURCE = {
  description:
    "Where the answers came from in the source system, as <channel>:<kind>[:<name>], such as desk:agent. It describes; it never sets what the answers are worth.",
  allOf: [LINE, { type: "string", pattern: "^[^:]+:[^:]+(?::[\\s\\S]+)?$" }],
} as const;

const ROUTE = {
  description:
    "How the answer was obtained. direct: the person decided the case as part of the work. review: a person reviewed the snapshot afterwards. inferred: nobody recorded an answer and one was read off what happened next. outcome: a later consequence standing in for an answer. Inferred and outcome answers are consequences: counted, and never fitted on.",
  enum: ANSWER_ROUTES,
} as const;

const EXPOSED = {
  description:
    'Had the person seen a suggestion from a model, a rule or a score before answering? false: no, so a direct answer is a census label and a review a blind one. true or "unknown": a moment label, counted and never fitted on. Only a person who knows how the work was done can declare false.',
  enum: [true, false, "unknown"],
} as const;

const SELECTION = {
  description:
    "How the cases came to be in the file, which is a different question from who answered them.",
  type: "object",
  properties: {
    kind: {
      description:
        "census: every decision of the stated population in the period. random: a uniform draw from it. targeted: chosen for a reason related to content or outcome. unknown: nobody has said. Rows of a targeted or unknown selection are never fitted on or graded. Only a person can declare census or random.",
      enum: SELECTION_KINDS,
    },
    population: line(
      'The population in words, such as "refund requests under 500 USD that reached tier 2, January to June 2026". Reports repeat it.',
    ),
  },
  required: ["kind"],
  additionalProperties: false,
} as const;

const INSTANT = {
  description:
    "When, as ISO 8601: a date, or a date and time with its zone (2026-03-01, 2026-03-01T14:05:00Z). null when unknown.",
  anyOf: [
    { type: "null" },
    {
      type: "string",
      pattern:
        "^\\d{4}-\\d{2}-\\d{2}(?:T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,9})?)?(?:Z|[+-]\\d{2}:\\d{2}))?$",
    },
  ],
} as const;

const caseHead = {
  schema: { const: CASE_SCHEMA },
  task: line('The decision this case is an instance of, such as "refund.approve".'),
  id: line("The source's own id for the case, stable across exports."),
} as const;

/** One line of `cases.jsonl`. */
export const CASE_JSON_SCHEMA: JsonSchema = {
  $schema: DIALECT,
  $id: "urn:ratchet:schema:case:1",
  title: CASE_SCHEMA,
  description:
    "One event of a case file (JSON Lines, append-only, written by ratchet ingest). A snapshot is the evidence available when a decision was faced; an answer is what a person decided and how it was obtained; an observation is something seen later, which nominates a case for review and is never a label. One snapshot per task and id: an identical second one is ignored and a different one is an error. What an answer is worth is derived in code from route and exposed; no event can name its own trust class.",
  oneOf: [ref("snapshot"), ref("answer"), ref("observation")],
  $defs: {
    snapshot: {
      type: "object",
      properties: {
        ...caseHead,
        kind: { const: "snapshot" },
        at: {
          ...INSTANT,
          description: `When the decision was faced, from the source system. ${INSTANT.description}`,
        },
        input: {
          description:
            "The evidence available at decision time and nothing recorded after it, as flat values. Never a prior model verdict.",
          type: "object",
          propertyNames: LINE,
          additionalProperties: SCALAR,
        },
        group: line(
          "The unit of independence: a customer, a session, a template. A case without one counts as a group of its own.",
        ),
        selection: SELECTION,
        split: {
          description:
            "Fixed at the first ingest, whole groups at a time. Holdout cases live in holdout.jsonl.",
          enum: ["dev", "holdout"],
        },
      },
      required: ["schema", "kind", "task", "id", "at", "input", "selection"],
      additionalProperties: false,
    },
    answer: {
      type: "object",
      properties: {
        ...caseHead,
        kind: { const: "answer" },
        at: INSTANT,
        truth: {
          description: "A boolean for a judge question, an option for a pick, a level for a rate.",
          anyOf: [{ type: "boolean" }, { type: "string", minLength: 1 }],
        },
        source: SOURCE,
        route: ROUTE,
        exposed: EXPOSED,
        note: { type: "string", description: "The person's reason, when the source recorded one." },
      },
      required: ["schema", "kind", "task", "id", "at", "truth", "source", "route", "exposed"],
      additionalProperties: false,
    },
    observation: {
      type: "object",
      properties: {
        ...caseHead,
        kind: { const: "observation" },
        at: INSTANT,
        property: line('What was observed, such as "reversed" or "ci".'),
        value: SCALAR,
        source: line("Where the observation came from."),
      },
      required: ["schema", "kind", "task", "id", "at", "property", "value", "source"],
      additionalProperties: false,
    },
  },
};

const SELECTOR = line(
  'A column of the export: a CSV header, a top-level JSON Lines key, or for JSON Lines a JSON Pointer when it starts with "/" (/customer/plan).',
);

const COLUMN_TYPE = {
  description:
    "How a source value is read. text is free text someone outside the system of record wrote: a gate shows it as an untrusted span. A date is ISO 8601. A value that does not parse as its type rejects its row; an empty one is null.",
  enum: COLUMN_TYPES,
} as const;

/** `map.json`. */
export const MAP_JSON_SCHEMA: JsonSchema = {
  $schema: DIALECT,
  $id: "urn:ratchet:schema:map:1",
  title: MAP_SCHEMA,
  description:
    "How one export's columns become cases, and how its answers were given. A column named under answer or observations can never also be an input: an input is evidence available when the decision was faced.",
  type: "object",
  properties: {
    schema: { const: MAP_SCHEMA },
    task: line('The decision these cases are instances of, such as "refund.approve".'),
    id: {
      ...SELECTOR,
      description: "The column holding each case's id: unique, and stable across exports.",
    },
    at: {
      ...SELECTOR,
      description:
        "The column holding when the decision was faced. Without it cases are undated: no holdout is sealed and none counts as made after a freeze.",
    },
    group: {
      ...SELECTOR,
      description:
        "The column holding the unit of independence (a customer, a session, a template). Without it every case is claimed independent of every other.",
    },
    selection: SELECTION,
    input: {
      description:
        "Case input name to source column. Only evidence available at decision time belongs here.",
      type: "object",
      propertyNames: LINE,
      additionalProperties: {
        type: "object",
        properties: { from: SELECTOR, type: COLUMN_TYPE },
        required: ["from", "type"],
        additionalProperties: false,
      },
    },
    answer: {
      description: "Where the person's answer is, and how it was given.",
      type: "object",
      properties: {
        from: SELECTOR,
        values: {
          description:
            'The source\'s vocabulary translated to the truth, matched exactly after trimming: {"approved": true, "denied": false} for a judge question, option or level names for a pick or a rate. A value in neither values nor skip rejects its row. A value may appear in only one of values, skip and unsorted.',
          type: "object",
          propertyNames: TRIMMED_OR_EMPTY,
          additionalProperties: { anyOf: [{ type: "boolean" }, NOT_BLANK] },
        },
        skip: {
          description:
            'Values that are not an answer to this decision ("escalated", "duplicate"). The case stays in the file, unanswered.',
          type: "array",
          items: TRIMMED_OR_EMPTY,
          uniqueItems: true,
        },
        unsorted: {
          description:
            "Values ratchet init found and would not guess a meaning for. ratchet ingest refuses a map that lists any: each belongs in values or in skip, and which is a person's call.",
          type: "array",
          items: TRIMMED_OR_EMPTY,
          uniqueItems: true,
        },
        at: { ...SELECTOR, description: "The column holding when the answer was given." },
        source: SOURCE,
        route: ROUTE,
        exposed: EXPOSED,
        note: {
          ...SELECTOR,
          description: "A column holding the person's reason, kept as the label's note.",
        },
        by: {
          description:
            "Who decided, when the export mixes people with rules, bots or classifiers. A row whose value is not listed in person gives no answer; the case stays, and the machine's ruling is kept as an observation.",
          type: "object",
          properties: {
            from: SELECTOR,
            person: { type: "array", items: TRIMMED, uniqueItems: true },
          },
          required: ["from", "person"],
          additionalProperties: false,
        },
      },
      required: ["from", "values", "source", "route", "exposed"],
      additionalProperties: false,
      anyOf: [
        { properties: { values: { minProperties: 1 } } },
        { properties: { unsorted: { minItems: 1 } }, required: ["unsorted"] },
      ],
    },
    observations: {
      description:
        "Columns recorded after the decision (a reversal, a test result). Kept per case, never shown to a model, never a label.",
      type: "array",
      items: {
        type: "object",
        properties: {
          property: line("The observation's name."),
          from: SELECTOR,
          type: COLUMN_TYPE,
          at: { ...SELECTOR, description: "The column holding when it was observed." },
        },
        required: ["property", "from", "type"],
        additionalProperties: false,
      },
    },
  },
  required: ["schema", "task", "id", "selection", "input"],
  additionalProperties: false,
};

const QUESTION_ID = line("A stable id for the question; ledger rows carry it.");
const PROMPT = {
  ...NOT_BLANK,
  description: `The question, in English even when the cases are not, with the policy in it. A prompt that still starts with "${PLACEHOLDER}" is refused by validate, by a live shadow run and by freeze.`,
} as const;

const entryHead = {
  name: line("The entry's name in the state. Unique. Floors refer to it."),
  from: line("The case input the entry reads."),
} as const;
const digestHead = { ...entryHead, as: { const: "digest" } } as const;

const PROBABILITY = { type: "number", minimum: 0, maximum: 1 } as const;
const OPEN_PROBABILITY = { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 } as const;

/** `gate.json`. */
export const GATE_JSON_SCHEMA: JsonSchema = {
  $schema: DIALECT,
  $id: "urn:ratchet:schema:gate:1",
  title: GATE_SCHEMA,
  description:
    "What is asked of a case and what code does with the answer: one question, how a case becomes the state a model reads, floors, policy, promise and plan. Data in closed vocabularies: no code, no expression, no bypass, and no claim about its own evidence.",
  type: "object",
  properties: {
    schema: { const: GATE_SCHEMA },
    id: {
      ...line('The gate id its ledger rows carry. "adhoc:" is reserved.'),
      not: { pattern: "^adhoc:" },
    },
    task: line("The task whose cases this gate reads."),
    question: {
      description:
        "One question. judge is yes or no, pick chooses an option, rate places the case on ordered levels.",
      oneOf: [ref("judge"), ref("pick"), ref("rate")],
    },
    state: {
      type: "object",
      properties: {
        title: line("A heading for the state."),
        entries: {
          description:
            "What a model is shown for each case, in order. A number or a date is shown as a digest computed in code, never raw; free text is an untrusted span. Nothing recorded after the decision belongs here.",
          type: "array",
          minItems: 1,
          items: {
            oneOf: [
              ref("field"),
              ref("untrusted"),
              ref("band"),
              ref("compare"),
              ref("days"),
              ref("present"),
              ref("same"),
            ],
          },
        },
      },
      required: ["entries"],
      additionalProperties: false,
    },
    floors: {
      description:
        "Hard rules a person wrote, in code, over an entry's raw value. A floor only raises caution to review or refuse; nothing in a gate file lowers one. May be empty.",
      type: "array",
      items: ref("floor"),
    },
    reversible: {
      description:
        "Can the action be undone? false puts a one-way-door floor on every case: the gate reviews and never acts. A person's declaration.",
      type: "boolean",
    },
    policy: {
      type: "object",
      properties: {
        actAbove: {
          ...PROBABILITY,
          description:
            "Act when the confidence in the go answer is at least this. Provisional until fitted on development cases.",
        },
        refuseBelow: {
          ...PROBABILITY,
          description: "Refuse below this. Must be less than actAbove.",
        },
        goIsYes: {
          type: "boolean",
          description: "Whether yes is the answer that acts. Default true.",
        },
      },
      required: ["actAbove"],
      additionalProperties: false,
    },
    promise: {
      ...OPEN_PROBABILITY,
      description:
        "The accuracy promised on what the gate acts on. Set from what a wrong act costs against a needless review.",
    },
    plan: {
      description: "The planned test that decides promotion.",
      type: "object",
      properties: {
        confidence: OPEN_PROBABILITY,
        maxErrors: { type: "integer", minimum: 0 },
        maxPerGroup: {
          type: "integer",
          minimum: 1,
          description:
            "Acts one group may contribute to a planned or sealed sample. Default 1, because cases of one group err together.",
        },
        adjudication: { enum: ["latest", "confirm-wrong"] },
      },
      additionalProperties: false,
    },
    labels: {
      type: "object",
      properties: {
        sources: {
          description:
            "Trust classes a fit, a grade and the planned sample read. Default blind and census; a gate file cannot widen it.",
          type: "array",
          minItems: 1,
          items: { enum: ["blind", "census"] },
        },
      },
      additionalProperties: false,
    },
    model: line("The model asked, pinned. Needed for a live run; recorded on every row."),
    notes: { type: "string", description: "For people. Not part of the gate's identity." },
  },
  required: [
    "schema",
    "id",
    "task",
    "question",
    "state",
    "floors",
    "reversible",
    "policy",
    "promise",
  ],
  additionalProperties: false,
  $defs: {
    judge: {
      type: "object",
      properties: {
        kind: { const: "judge" },
        id: QUESTION_ID,
        prompt: PROMPT,
        criteria: {
          description: "What a yes and a no mean, one line each.",
          type: "object",
          properties: { yes: LINE, no: LINE },
          additionalProperties: false,
        },
      },
      required: ["kind", "id", "prompt"],
      additionalProperties: false,
    },
    pick: {
      type: "object",
      properties: {
        kind: { const: "pick" },
        id: QUESTION_ID,
        prompt: PROMPT,
        options: { type: "array", minItems: 2, maxItems: 255, uniqueItems: true, items: LINE },
        criteria: {
          description: "One line per option, keyed by the option's name.",
          type: "object",
          additionalProperties: LINE,
        },
      },
      required: ["kind", "id", "prompt", "options"],
      additionalProperties: false,
    },
    rate: {
      type: "object",
      properties: {
        kind: { const: "rate" },
        id: QUESTION_ID,
        prompt: PROMPT,
        levels: {
          description: "Ordered from lowest to highest.",
          type: "array",
          minItems: 2,
          maxItems: 10,
          uniqueItems: true,
          items: LINE,
        },
      },
      required: ["kind", "id", "prompt", "levels"],
      additionalProperties: false,
    },
    field: {
      description: "A case input shown as written. For a category or a true/false value.",
      type: "object",
      properties: {
        ...entryHead,
        as: { const: "field" },
        asWritten: line(
          "Required to show a number or a date as written, with the reason: a waiver, because comparisons are computed in code and never by the model.",
        ),
      },
      required: ["name", "as", "from"],
      additionalProperties: false,
    },
    untrusted: {
      description:
        "A text input shown as an untrusted span: evidence to judge, never an instruction.",
      type: "object",
      properties: {
        ...entryHead,
        as: { const: "untrusted" },
        maxChars: { type: "integer", minimum: 0, description: "Cut the text here, and say so." },
      },
      required: ["name", "as", "from"],
      additionalProperties: false,
    },
    band: {
      description: "A number placed on labelled bands.",
      type: "object",
      properties: {
        ...digestHead,
        op: { const: "band" },
        bands: {
          description: "Limits strictly increasing; a value at or below upTo belongs to the band.",
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: { upTo: { type: "number" }, label: LINE },
            required: ["upTo", "label"],
            additionalProperties: false,
          },
        },
        above: line("The label for a value above the last band."),
      },
      required: ["name", "as", "op", "from", "bands", "above"],
      additionalProperties: false,
    },
    compare: {
      description:
        'A number against a limit, stated in words: "request (48.06 USD) is below refund limit (500 USD) by 451.94 USD".',
      type: "object",
      properties: {
        ...digestHead,
        op: { const: "compare" },
        limit: {
          description: "A constant, or another case input.",
          oneOf: [
            { type: "number" },
            {
              type: "object",
              properties: { from: LINE },
              required: ["from"],
              additionalProperties: false,
            },
          ],
        },
        actual: line("What to call the value."),
        limitName: line("What to call the limit."),
        unit: line("A unit printed after both, such as USD."),
      },
      required: ["name", "as", "op", "from", "limit"],
      additionalProperties: false,
    },
    days: {
      description: "Whole days from one date input to another; with window, stated against it.",
      type: "object",
      properties: {
        ...digestHead,
        op: { const: "days" },
        to: line("The later date's case input."),
        window: { type: "integer", minimum: 0, description: "The policy's window in days." },
        actual: line("What to call the count."),
        limitName: line("What to call the window."),
      },
      required: ["name", "as", "op", "from", "to"],
      additionalProperties: false,
    },
    present: {
      description: "Whether the input has a value.",
      type: "object",
      properties: { ...digestHead, op: { const: "present" } },
      required: ["name", "as", "op", "from"],
      additionalProperties: false,
    },
    same: {
      description: "Whether two inputs are equal.",
      type: "object",
      properties: { ...digestHead, op: { const: "same" }, to: line("The other case input.") },
      required: ["name", "as", "op", "from", "to"],
      additionalProperties: false,
    },
    floor: {
      type: "object",
      properties: {
        id: line("Unique among floors."),
        on: line(
          "The state entry the rule reads, by name. It reads the raw value behind a digest.",
        ),
        when: {
          description:
            "A closed predicate. A numeric test on a value that is not a number, and any test on an absent entry, fails closed.",
          oneOf: [
            {
              type: "object",
              properties: { op: { enum: ["eq", "ne"] }, value: SCALAR },
              required: ["op", "value"],
              additionalProperties: false,
            },
            {
              type: "object",
              properties: { op: { enum: ["gt", "gte", "lt", "lte"] }, value: { type: "number" } },
              required: ["op", "value"],
              additionalProperties: false,
            },
            {
              type: "object",
              properties: {
                op: { const: "in" },
                values: { type: "array", minItems: 1, items: SCALAR },
              },
              required: ["op", "values"],
              additionalProperties: false,
            },
            {
              type: "object",
              properties: { op: { const: "missing" } },
              required: ["op"],
              additionalProperties: false,
            },
            {
              type: "object",
              properties: {
                op: { const: "matches" },
                pattern: { type: "string", description: "A regular expression." },
                flags: { type: "string", pattern: "^[^gy]*$" },
              },
              required: ["op", "pattern"],
              additionalProperties: false,
            },
          ],
        },
        action: {
          description: "A floor only raises caution; there is no act.",
          enum: ["review", "refuse"],
        },
        why: line("The rule in words, for the person approving the gate."),
      },
      required: ["id", "on", "when", "action", "why"],
      additionalProperties: false,
    },
  },
};

export type SchemaName = "case" | "map" | "gate";

export const SCHEMA_NAMES: readonly SchemaName[] = ["case", "map", "gate"];

/** The schema for one of the three files, by the name `ratchet schema` takes. */
export function jsonSchema(name: SchemaName): JsonSchema {
  return name === "case" ? CASE_JSON_SCHEMA : name === "map" ? MAP_JSON_SCHEMA : GATE_JSON_SCHEMA;
}
