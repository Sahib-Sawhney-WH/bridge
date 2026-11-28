import type { RunbookFile } from "../../lib/schema";
import { isPlainObject, type JsonObject } from "../results/parse";
import { flagBase, ownVariable, RESERVED } from "./placeholders";

/** The tail of the load-time message for a bad field path. Mirrors `valid_field` in src-tauri/src/runbooks/flow.rs. */
export const FIELD_RULE = "Use letters, digits, _, @ and -, with dots between nested names.";

const MAX_FIELD = 100;
const SEGMENT = /^[A-Za-z0-9_@-]+$/;

/** `^[A-Za-z0-9_@-]+(\.[A-Za-z0-9_@-]+)*$`, at most 100 characters. */
export function isValidField(field: string): boolean {
  return [...field].length <= MAX_FIELD && field.split(".").every((seg) => SEGMENT.test(seg));
}

/** Mirror of SECRET_FIELD_WORDS in src-tauri/src/redact.rs. Keep the two lists identical. */
export const SECRET_FIELD_WORDS: readonly string[] = ["secret", "password", "passwd", "token", "credential", "connectionstring"];

/** Mirror of `is_secret_field`: judged by the last segment, lowercased with `_` and `-` removed. */
export function isSecretField(field: string): boolean {
  const last = field.split(".").pop() ?? field;
  const name = last.replace(/[_-]/g, "").toLowerCase();
  return SECRET_FIELD_WORDS.some((w) => name.includes(w)) || name.endsWith("key") || name.endsWith("keys");
}

/** The value at a dotted path, walking own keys exactly (case-sensitive). Undefined when any step is missing. */
export function fieldValue(row: JsonObject, field: string): unknown {
  let v: unknown = row;
  for (const seg of field.split(".")) {
    if (!isPlainObject(v) || !Object.hasOwn(v, seg)) return undefined;
    v = v[seg];
  }
  return v;
}

/** Why there are no rows: no JSON at all, or JSON that isn't an object or a list of objects. */
export type NoRows = "notJson" | "notList";

function noRows(field: string, why: NoRows): { error: string } {
  return {
    error:
      why === "notList"
        ? `This step's result isn't a list of objects, so Bridge couldn't keep ${field}.`
        : `This step's result wasn't JSON, so Bridge couldn't keep ${field}.`,
  };
}

/** Counts when it is not missing, null or "" (no trimming, as in the exports). */
const counts = (v: unknown): boolean => v !== undefined && v !== null && v !== "";
const isCompound = (v: unknown): boolean => typeof v === "object" && v !== null;

function valuesOf(objects: JsonObject[], field: string): unknown[] {
  return objects.map((row) => fieldValue(row, field)).filter(counts);
}

/** Kept text: booleans as true/false, numbers as written, strings as they are. */
function asText(v: unknown): string {
  return typeof v === "string" ? v : String(v);
}

/** One value from a step's rows. Mirrors rb_one / Get-RbField in the exports. */
export function extractOne(objects: JsonObject[] | null, field: string, why: NoRows = "notJson"): { value: string } | { error: string } {
  if (objects === null) return noRows(field, why);
  if (objects.length > 1) return { error: `Expected one ${field}, found ${objects.length}.` };
  const first = valuesOf(objects, field)[0];
  if (first === undefined) return { error: `Expected one ${field}, found none.` };
  if (isCompound(first)) return { error: `${field} is not a single value.` };
  return { value: asText(first) };
}

/** Trimmed, non-empty lines of a list's text. */
export function listItems(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/** The non-empty values of a field over every row, in row order. Mirrors rb_list. */
export function extractList(objects: JsonObject[] | null, field: string, why: NoRows = "notJson"): { items: string[] } | { error: string } {
  if (objects === null) return noRows(field, why);
  const values = valuesOf(objects, field);
  if (values.some(isCompound)) return { error: `${field} is not a single value.` };
  const items = values.flatMap((v) => listItems(asText(v)));
  if (items.length === 0) return { error: `Found no ${field} values.` };
  return { items };
}

/** The 0-based step that keeps the variable, or null. */
export function keptBy(rb: RunbookFile, name: string): number | null {
  const i = rb.steps.findIndex((s) => s.keep !== undefined && Object.hasOwn(s.keep, name));
  return i < 0 ? null : i;
}

/** "EnvironmentId" becomes "environment_id": a variable name nobody has used or reserved. */
export function suggestKeepName(field: string, rb: RunbookFile): string {
  const snake = field.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[.@-]/g, "_");
  const base = flagBase(snake);
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}_${n}`;
    if (!RESERVED.includes(name) && ownVariable(rb, name) === undefined) return name;
  }
}

const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

/** Columns hiding a secret field: equal to it, or a dotted parent or child of it. */
export function maskedColumns(secretFields: string[], columns: string[]): string[] {
  return columns.filter((c) => secretFields.some((f) => overlaps(c, f)));
}

/** True while the open runbook still has the step this result came from: same file & library, and the step at that index has the same argv. */
export function sourceMatches(
  open: { slug: string; libraryId?: string; runbook: RunbookFile } | null,
  source: { slug: string; libraryId?: string; step: number; argv: string[] },
): boolean {
  const sameFile = open !== null && open.slug === source.slug && (open.libraryId ?? "") === (source.libraryId ?? "");
  return argvEqual(sameFile ? open.runbook.steps[source.step]?.argv : undefined, source.argv);
}

export function argvEqual(a: string[] | undefined, b: string[]): boolean {
  return a !== undefined && a.length === b.length && a.every((x, i) => x === b[i]);
}

/** The fields the step (0-based) keeps into secret variables. */
export function secretKeptFields(rb: RunbookFile, step: number): string[] {
  const keep = rb.steps[step]?.keep ?? {};
  return Object.entries(keep)
    .filter(([name]) => ownVariable(rb, name)?.secret === true)
    .map(([, field]) => field);
}
