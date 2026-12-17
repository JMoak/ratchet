import type { AcceptancePlan } from "../acceptance.ts";
import { entryFloor, type FloorRule, floorOn, matches, oneWayDoor } from "../floors.ts";
import type { GateSpec } from "../gate.ts";
import { isLabelRule } from "../ledger/labels.ts";
import { hashState } from "../ledger/ledger.ts";
import { GROUP_TAG_PREFIX } from "../ledger/origin.ts";
import { type FitClass, isFitClass } from "../ledger/sources.ts";
import { isProbability, judge, pick, rate } from "../questions.ts";
import { band, compare, count, daysBetween } from "../recipes/digest.ts";
import { State } from "../state.ts";
import type { CaseInput, CaseValue } from "./case.ts";
import {
  type DigestEntry,
  type EntrySpec,
  type FloorSpec,
  type FloorWhen,
  GATE_SCHEMA,
  type GateFile,
} from "./files.ts";

export class GateFileError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid gate file:\n${problems.join("\n")}`);
    this.name = "GateFileError";
  }
}

type Row = Record<string, unknown>;
const lineBreak = /[\r\n\v\f\u0085\u2028\u2029]/;
const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const scalar = (x: unknown): x is CaseValue =>
  x === null || typeof x === "string" || typeof x === "boolean" || finite(x);
const openProbability = (x: unknown) => isProbability(x) && x > 0 && x < 1;

/** SDK callers can hand us more than JSON. Never invoke a getter or a custom serializer. */
function dataOnly(value: object): boolean {
  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
    return false;
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) return false;
  return keys.every((key) => {
    if (array && key === "length") return true;
    if (typeof key !== "string" || (array && !/^(0|[1-9]\d*)$/.test(key))) return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return (
      descriptor?.enumerable && "value" in descriptor && typeof descriptor.value !== "function"
    );
  });
}

/** Collect independent mistakes in one pass so a draft can be corrected in one round. */
class GateCheck {
  readonly problems: string[] = [];

  check(ok: boolean, path: string, why: string): void {
    if (!ok) this.problems.push(`${path}: ${why}`);
  }

  object(x: unknown, path: string): x is Row {
    const ok = typeof x === "object" && x !== null && !Array.isArray(x) && dataOnly(x);
    this.check(ok, path, "expected a plain data object");
    return ok;
  }

  keys(row: Row, path: string, allowed: readonly string[]): void {
    for (const k of Object.keys(row)) {
      this.check(allowed.includes(k), `${path}.${k}`, "unexpected key");
    }
  }

  list(x: unknown, path: string, nonempty = true): x is unknown[] {
    if (!Array.isArray(x) || !dataOnly(x)) {
      this.problems.push(`${path}: expected a plain array`);
      return false;
    }
    this.check(!nonempty || x.length > 0, path, "must not be empty");
    return true;
  }

  line(x: unknown, path: string): x is string {
    const ok = typeof x === "string" && x.trim() !== "" && !lineBreak.test(x);
    this.check(ok, path, "expected a non-empty single-line string");
    return ok;
  }

  optionalLines(row: Row, path: string, ...keys: string[]): void {
    for (const k of keys) if (Object.hasOwn(row, k)) this.line(row[k], `${path}.${k}`);
  }

  integer(row: Row, path: string, key: string, min = 0): void {
    if (!Object.hasOwn(row, key)) return;
    const x = row[key];
    this.check(
      finite(x) && Number.isSafeInteger(x) && x >= min,
      `${path}.${key}`,
      `expected an integer >= ${min}`,
    );
  }

  question(q: unknown): void {
    if (!this.object(q, "question")) return;
    const common = ["kind", "id", "prompt"];
    this.line(q.id, "question.id");
    // Supplying the id even on an invalid draft avoids consuming the process-local counter.
    const id = typeof q.id === "string" ? q.id : "";
    const prompt = typeof q.prompt === "string" ? q.prompt : "";
    if (q.kind !== "judge")
      this.check(!!prompt.trim(), "question.prompt", "expected a non-empty prompt");
    let allowed: readonly string[] = [];
    try {
      switch (q.kind) {
        case "judge":
          this.keys(q, "question", [...common, "criteria"]);
          allowed = ["yes", "no"];
          judge(prompt, { id });
          break;
        case "pick":
        case "rate": {
          const key = q.kind === "pick" ? "options" : "levels";
          this.keys(q, "question", [...common, key, ...(q.kind === "pick" ? ["criteria"] : [])]);
          const items = q[key];
          if (this.list(items, `question.${key}`)) {
            const strings: string[] = [];
            for (const [i, s] of items.entries()) {
              if (this.line(s, `question.${key}[${i}]`)) strings.push(s);
            }
            if (q.kind === "pick") {
              allowed = strings;
              pick(prompt, strings, { id });
            } else rate(prompt, strings, { id });
          }
          break;
        }
        default:
          this.check(false, "question.kind", "expected judge, pick or rate");
      }
    } catch (e) {
      this.problems.push(`question: ${(e as Error).message}`);
    }
    if (
      q.kind !== "rate" &&
      Object.hasOwn(q, "criteria") &&
      this.object(q.criteria, "question.criteria")
    ) {
      this.keys(q.criteria, "question.criteria", allowed);
      for (const [k, v] of Object.entries(q.criteria)) this.line(v, `question.criteria.${k}`);
    }
  }

  entry(e: unknown, path: string, names: Set<string>): void {
    if (!this.object(e, path)) return;
    if (this.line(e.name, `${path}.name`)) {
      this.check(!names.has(e.name), `${path}.name`, `duplicate entry "${e.name}"`);
      names.add(e.name);
    }
    this.line(e.from, `${path}.from`);
    const common = ["name", "as", "from"];
    switch (e.as) {
      case "field":
        this.keys(e, path, [...common, "asWritten"]);
        this.optionalLines(e, path, "asWritten");
        return;
      case "untrusted":
        this.keys(e, path, [...common, "maxChars"]);
        this.integer(e, path, "maxChars");
        return;
      case "digest":
        common.push("op");
        break;
      default:
        this.check(false, `${path}.as`, "expected field, digest or untrusted");
        return;
    }
    switch (e.op) {
      case "band": {
        this.keys(e, path, [...common, "bands", "above"]);
        this.line(e.above, `${path}.above`);
        if (!this.list(e.bands, `${path}.bands`)) break;
        let last = Number.NEGATIVE_INFINITY;
        for (const [i, b] of e.bands.entries()) {
          const at = `${path}.bands[${i}]`;
          if (!this.object(b, at)) continue;
          this.keys(b, at, ["upTo", "label"]);
          this.check(
            finite(b.upTo) && b.upTo > last,
            `${at}.upTo`,
            "expected finite, strictly increasing band limits",
          );
          if (finite(b.upTo)) last = b.upTo;
          this.line(b.label, `${at}.label`);
        }
        break;
      }
      case "compare":
        this.keys(e, path, [...common, "limit", "actual", "limitName", "unit"]);
        this.optionalLines(e, path, "actual", "limitName", "unit");
        if (!finite(e.limit) && this.object(e.limit, `${path}.limit`)) {
          this.keys(e.limit, `${path}.limit`, ["from"]);
          this.line(e.limit.from, `${path}.limit.from`);
        }
        break;
      case "days":
        this.keys(e, path, [...common, "to", "window", "actual", "limitName"]);
        this.line(e.to, `${path}.to`);
        this.integer(e, path, "window");
        this.optionalLines(e, path, "actual", "limitName");
        break;
      case "same":
        this.keys(e, path, [...common, "to"]);
        this.line(e.to, `${path}.to`);
        break;
      case "present":
        this.keys(e, path, common);
        break;
      default:
        this.check(false, `${path}.op`, "expected band, compare, days, present or same");
    }
  }

  when(w: unknown, path: string): void {
    if (!this.object(w, path)) return;
    switch (w.op) {
      case "eq":
      case "ne":
        this.keys(w, path, ["op", "value"]);
        this.check(scalar(w.value), `${path}.value`, "expected a case scalar");
        break;
      case "gt":
      case "gte":
      case "lt":
      case "lte":
        this.keys(w, path, ["op", "value"]);
        this.check(finite(w.value), `${path}.value`, "expected a finite number");
        break;
      case "in":
        this.keys(w, path, ["op", "values"]);
        if (this.list(w.values, `${path}.values`)) {
          for (const [i, v] of w.values.entries()) {
            this.check(scalar(v), `${path}.values[${i}]`, "expected a case scalar");
          }
        }
        break;
      case "missing":
        this.keys(w, path, ["op"]);
        break;
      case "matches": {
        this.keys(w, path, ["op", "pattern", "flags"]);
        this.check(
          typeof w.pattern === "string",
          `${path}.pattern`,
          "expected a regular expression string",
        );
        const flags = Object.hasOwn(w, "flags") ? w.flags : "";
        this.check(
          typeof flags === "string" && !/[gy]/.test(flags),
          `${path}.flags`,
          "expected flags without g or y",
        );
        if (typeof w.pattern === "string" && typeof flags === "string") {
          try {
            new RegExp(w.pattern, flags);
          } catch (e) {
            this.problems.push(`${path}.pattern: ${(e as Error).message}`);
          }
        }
        break;
      }
      default:
        this.check(false, `${path}.op`, "unknown floor predicate");
    }
  }

  file(f: unknown): void {
    if (!this.object(f, "gate")) return;
    this.keys(f, "gate", [
      "schema",
      "id",
      "task",
      "question",
      "state",
      "floors",
      "reversible",
      "policy",
      "promise",
      "plan",
      "labels",
      "model",
      "notes",
    ]);
    this.check(f.schema === GATE_SCHEMA, "schema", `expected "${GATE_SCHEMA}"`);
    if (this.line(f.id, "id")) this.check(!f.id.startsWith("adhoc:"), "id", '"adhoc:" is reserved');
    this.line(f.task, "task");
    this.question(f.question);
    const names = new Set<string>();
    if (this.object(f.state, "state")) {
      this.keys(f.state, "state", ["title", "entries"]);
      this.optionalLines(f.state, "state", "title");
      if (this.list(f.state.entries, "state.entries")) {
        for (const [i, entry] of f.state.entries.entries())
          this.entry(entry, `state.entries[${i}]`, names);
      }
    }
    this.check(typeof f.reversible === "boolean", "reversible", "expected a boolean");
    if (this.list(f.floors, "floors", false)) {
      const ids = new Set<string>(f.reversible === false ? ["oneWayDoor"] : []);
      for (const [i, floor] of f.floors.entries()) {
        const path = `floors[${i}]`;
        if (!this.object(floor, path)) continue;
        this.keys(floor, path, ["id", "on", "when", "action", "why"]);
        if (this.line(floor.id, `${path}.id`)) {
          this.check(!ids.has(floor.id), `${path}.id`, `duplicate floor "${floor.id}"`);
          ids.add(floor.id);
        }
        if (this.line(floor.on, `${path}.on`)) {
          this.check(names.has(floor.on), `${path}.on`, `no entry named "${floor.on}"`);
        }
        this.when(floor.when, `${path}.when`);
        this.check(
          floor.action === "review" || floor.action === "refuse",
          `${path}.action`,
          "expected review or refuse",
        );
        this.line(floor.why, `${path}.why`);
      }
    }
    const p = f.policy;
    if (this.object(p, "policy")) {
      this.keys(p, "policy", ["actAbove", "refuseBelow", "goIsYes"]);
      this.check(isProbability(p.actAbove), "policy.actAbove", "expected a probability");
      if (Object.hasOwn(p, "refuseBelow")) {
        this.check(
          isProbability(p.refuseBelow) &&
            (!isProbability(p.actAbove) || p.refuseBelow < p.actAbove),
          "policy.refuseBelow",
          "expected a probability below actAbove",
        );
      }
      if (Object.hasOwn(p, "goIsYes"))
        this.check(typeof p.goIsYes === "boolean", "policy.goIsYes", "expected a boolean");
    }
    this.check(openProbability(f.promise), "promise", "must be strictly between 0 and 1");
    const plan = f.plan;
    if (Object.hasOwn(f, "plan") && this.object(plan, "plan")) {
      this.keys(plan, "plan", ["confidence", "maxErrors", "maxPerGroup", "adjudication"]);
      if (Object.hasOwn(plan, "confidence"))
        this.check(
          openProbability(plan.confidence),
          "plan.confidence",
          "must be strictly between 0 and 1",
        );
      this.integer(plan, "plan", "maxErrors");
      this.integer(plan, "plan", "maxPerGroup", 1);
      if (Object.hasOwn(plan, "adjudication"))
        this.check(
          isLabelRule(plan.adjudication),
          "plan.adjudication",
          "expected latest or confirm-wrong",
        );
    }
    const labels = f.labels;
    if (Object.hasOwn(f, "labels") && this.object(labels, "labels")) {
      this.keys(labels, "labels", ["sources"]);
      if (Object.hasOwn(labels, "sources") && this.list(labels.sources, "labels.sources")) {
        for (const [i, s] of labels.sources.entries()) {
          // Narrower than what a fit can read in code: a gate file may be a model's draft, so
          // it can name the two classes an import earns without assistance and cannot widen
          // its own evidence to assisted or unsourced labels. That stays an SDK decision.
          this.check(
            isFitClass(s) && (s === "blind" || s === "census"),
            `labels.sources[${i}]`,
            'expected "blind" or "census"',
          );
        }
      }
    }
    this.optionalLines(f, "gate", "model");
    if (Object.hasOwn(f, "notes"))
      this.check(typeof f.notes === "string", "notes", "expected a string");
  }
}

/** Preserve array order (including the rubric and rendered entries), sort only object keys. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, x) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((key) => [key, x[key]]),
        )
      : x,
  );
}

export function parseGateFile(value: unknown): GateFile {
  const check = new GateCheck();
  check.file(value);
  if (check.problems.length) throw new GateFileError(check.problems);
  // Copy the draft and stabilise the ledger's own order-sensitive hashQuestion as well.
  return JSON.parse(canonical(value)) as GateFile;
}

/** Numeric policy bars and the rollout plan have their own ledger identities. Polarity changes what acting means. */
export function hashGateFile(file: GateFile): string {
  const { task, question, state, floors, reversible, labels, model } = file;
  return hashState(
    canonical({
      task,
      question,
      state,
      floors,
      reversible,
      labels,
      model,
      goIsYes: file.policy.goIsYes ?? true,
    }),
  );
}

export interface CompiledGate {
  readonly file: GateFile;
  readonly evidenceVersion: string;
  readonly spec: GateSpec;
  readonly plan: AcceptancePlan;
  readonly sources: readonly FitClass[];
  readonly inputs: readonly string[];
  project(input: CaseInput): State;
}

function otherInput(e: EntrySpec): string | undefined {
  if (e.as !== "digest") return undefined;
  if (e.op === "same" || e.op === "days") return e.to;
  if (e.op === "compare" && typeof e.limit !== "number") return e.limit.from;
  return undefined;
}

function readInput(input: CaseInput, key: string): CaseValue {
  const value = Object.hasOwn(input, key) ? input[key] : undefined;
  if (value === undefined) throw new Error(`missing case input "${key}"`);
  return value;
}

function numberInput(value: unknown, name: string): number {
  if (!finite(value)) throw new Error(`input "${name}" must be a finite number`);
  return value;
}

function digest(
  e: DigestEntry,
  raw: CaseValue,
  input: CaseInput,
): { value: string | boolean; raw: CaseValue } {
  // Check both lookups before propagating a null. Even an unknown amount needs the right map.
  const key = otherInput(e);
  const other = key === undefined ? undefined : readInput(input, key);
  if (raw === null || other === null) return { value: "unknown", raw: null };
  switch (e.op) {
    case "band":
      return { value: band(numberInput(raw, e.from), e.bands, e.above), raw };
    case "compare": {
      const limit = typeof e.limit === "number" ? e.limit : numberInput(other, e.limit.from);
      return {
        value: compare(numberInput(raw, e.from), limit, {
          ...(e.actual !== undefined ? { actual: e.actual } : {}),
          ...(e.limitName !== undefined ? { limit: e.limitName } : {}),
          ...(e.unit !== undefined ? { unit: e.unit } : {}),
        }),
        raw,
      };
    }
    case "days": {
      if (typeof raw !== "string" || typeof other !== "string")
        throw new Error(`inputs "${e.from}" and "${e.to}" must be dates`);
      const days = daysBetween(raw, other);
      return {
        value:
          e.window === undefined
            ? count(days, "day")
            : compare(days, e.window, {
                actual: e.actual ?? "age",
                limit: e.limitName ?? "window",
                unit: "days",
              }),
        raw: days,
      };
    }
    case "present":
      return { value: raw !== "", raw };
    case "same":
      return { value: raw === other, raw };
  }
}

const isoDate = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}.*)?$/;

function project(file: GateFile, input: CaseInput): State {
  const builder = State.create(file.state.title);
  for (const e of file.state.entries) {
    const v = readInput(input, e.from);
    switch (e.as) {
      case "field":
        if (
          e.asWritten === undefined &&
          (typeof v === "number" || (typeof v === "string" && isoDate.test(v.trim())))
        ) {
          throw new Error(
            `field "${e.name}" from "${e.from}" needs an asWritten reason to show a raw number or date`,
          );
        }
        builder.field(e.name, v);
        break;
      case "untrusted":
        if (v !== null && typeof v !== "string")
          throw new Error(`input "${e.from}" must be text for an untrusted span`);
        builder.untrusted(e.name, v, e);
        break;
      case "digest": {
        const { value, raw } = digest(e, v, input);
        builder.digest(e.name, value, { raw });
        break;
      }
    }
  }
  return builder.build();
}

function predicate(
  w: Exclude<FloorWhen, { op: "missing" }>,
): (value: unknown) => boolean | "review" {
  switch (w.op) {
    case "eq":
      return (v) => v === w.value;
    case "ne":
      return (v) => v !== w.value;
    case "in":
      return (v) => scalar(v) && w.values.includes(v);
    case "matches": {
      const pattern = new RegExp(w.pattern, w.flags);
      return (v) => typeof v === "string" && matches(pattern, v);
    }
    case "gt":
      return (v) => (finite(v) ? v > w.value : "review");
    case "gte":
      return (v) => (finite(v) ? v >= w.value : "review");
    case "lt":
      return (v) => (finite(v) ? v < w.value : "review");
    case "lte":
      return (v) => (finite(v) ? v <= w.value : "review");
  }
}

function compileFloor(f: FloorSpec, entries: readonly EntrySpec[]): FloorRule {
  const untrusted = entries.some((e) => e.name === f.on && e.as === "untrusted");
  if (f.when.op === "missing") {
    // floorOn never calls its predicate for an absent entry. A hand-built state can omit
    // one, and a missing -> refuse rule must then impose the full refusal, not just review.
    return entryFloor((input) => {
      if (input.entries?.length === 0) return f.action;
      const entry = input.get(f.on, { untrusted, optional: true });
      const raw = entry?.raw !== undefined ? entry.raw : entry?.value;
      return raw === null || raw === undefined || raw === "" ? f.action : undefined;
    });
  }
  return floorOn(f.on, predicate(f.when), { action: f.action, untrusted });
}

export interface CompileOptions {
  /**
   * The exact model id the gate's rows record, which `Rollout` compares for drift. It is not the
   * file's `model`: that is the id asked for (`typesafe/jev-1.13`), and a provider reports a
   * dated one (`typesafe/jev-1.13-20260917`). A freeze reads the recorded id off the fit rows and
   * keeps it in the lock; without one the rollout scope pins no model.
   */
  readonly pin?: string;
}

export function compileGateFile(draft: GateFile, options: CompileOptions = {}): CompiledGate {
  // A typed caller can still pass unvalidated JSON. Check before constructing any executable rule.
  const file = parseGateFile(draft);
  const evidenceVersion = hashGateFile(file);
  const sources = file.labels?.sources ?? ["blind", "census"];
  const { maxPerGroup = 1, ...settings } = file.plan ?? {};
  const group = { tagPrefix: GROUP_TAG_PREFIX, maxPerGroup };
  const rollout = { ...settings, group, sources };
  const floors = file.floors.map((f) => compileFloor(f, file.state.entries));
  if (!file.reversible) floors.push(oneWayDoor(() => true));
  const inputs = new Set<string>();
  for (const entry of file.state.entries) {
    inputs.add(entry.from);
    const other = otherInput(entry);
    if (other !== undefined) inputs.add(other);
  }
  return {
    file,
    evidenceVersion,
    sources,
    inputs: [...inputs],
    plan: { target: file.promise, ...rollout },
    spec: {
      id: file.id,
      question: file.question,
      policy: file.policy,
      evidenceVersion,
      floors,
      promisedAccuracy: file.promise,
      mode: "shadow",
      rollout: {
        ...rollout,
        evidence: {
          version: evidenceVersion,
          ...(options.pin !== undefined ? { model: options.pin } : {}),
        },
      },
    },
    project: (input) => project(file, input),
  };
}
