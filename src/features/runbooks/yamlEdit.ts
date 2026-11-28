import { Document, isMap, isSeq, parse, parseDocument, Scalar, YAMLMap, YAMLSeq } from "yaml";
import type { RunbookFile, RunbookVariable } from "../../lib/schema";
import { requestsJson } from "../../lib/argv";
import type { Capture } from "./capture";
import { FIELD_RULE, isSecretField, isValidField, keptBy } from "./keep";
import { isValidName, ownVariable, parts, RESERVED, usedVariables } from "./placeholders";

const STRINGIFY = { lineWidth: 0 } as const;

function edit(text: string, change: (doc: Document) => void): string {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error(doc.errors[0]!.message);
  change(doc);
  const out = doc.toString(STRINGIFY);
  // The library writes LF; keep a CRLF file CRLF (ruling 6).
  return text.includes("\r\n") ? out.replace(/\r?\n/g, "\r\n") : out;
}

// yaml stores a comment above a collection's first item on the collection. Move it onto the item so it moves with it.
function hoist(coll: YAMLSeq): void {
  const first = coll.items[0] as { commentBefore?: string } | undefined;
  if (coll.commentBefore && first && !first.commentBefore) {
    first.commentBefore = coll.commentBefore;
    coll.commentBefore = undefined;
  }
}

function quoted(v: string): Scalar<string> {
  const s = new Scalar(v);
  s.type = Scalar.QUOTE_DOUBLE;
  return s;
}

function stepsOf(doc: Document): YAMLSeq | null {
  const steps = doc.get("steps", true);
  if (!isSeq(steps)) return null;
  hoist(steps);
  return steps;
}

function isKey(key: unknown, name: string): boolean {
  return key instanceof Scalar && key.value === name;
}

/** The `variables` map, created before `steps` when missing. An empty flow map becomes a block. */
function variablesOf(doc: Document): YAMLMap {
  const existing = doc.get("variables", true);
  if (isMap(existing)) {
    if (existing.items.length === 0) existing.flow = false;
    // No hoist here: appending never moves the first pair, and a pair has no comment slot of its own.
    return existing;
  }
  const map = new YAMLMap();
  const root = doc.contents;
  if (isMap(root)) {
    const at = root.items.findIndex((p) => isKey(p.key, "steps"));
    const pair = doc.createPair("variables", map);
    if (at < 0) root.items.push(pair);
    else root.items.splice(at, 0, pair);
  } else {
    doc.set("variables", map);
  }
  return map;
}

function addVariable(doc: Document, vars: YAMLMap, name: string, def: RunbookVariable): void {
  const node = doc.createNode(def);
  if (isMap(node)) node.flow = true;
  vars.set(name, node);
}

function stepCount(text: string): number {
  const rb = parse(text) as Partial<RunbookFile> | null;
  return Array.isArray(rb?.steps) ? rb.steps.length : 0;
}

export function addStep(text: string, plan: Capture): string {
  return edit(text, (doc) => {
    const entries = Object.entries(plan.variables);
    if (entries.length > 0) {
      const vars = variablesOf(doc);
      for (const [name, def] of entries) addVariable(doc, vars, name, def);
    }
    let seq = doc.get("steps", true);
    if (!isSeq(seq)) {
      seq = new YAMLSeq();
      doc.set("steps", seq);
    }
    const steps = seq as YAMLSeq;
    if (steps.items.length === 0) steps.flow = false;
    hoist(steps);
    const argv = new YAMLSeq();
    argv.flow = true;
    argv.items = plan.argv.map(quoted);
    const step = new YAMLMap();
    step.set("title", plan.title);
    step.set("argv", argv);
    steps.items.push(step);
  });
}

export function moveStep(text: string, from: number, to: number): string {
  const n = stepCount(text);
  if (from === to || from < 0 || to < 0 || from >= n || to >= n) return text;
  return edit(text, (doc) => {
    const steps = stepsOf(doc);
    if (!steps) return;
    const [item] = steps.items.splice(from, 1);
    steps.items.splice(to, 0, item);
  });
}

export function renameStep(text: string, i: number, title: string): string {
  if (i < 0 || i >= stepCount(text)) return text;
  return edit(text, (doc) => {
    stepsOf(doc);
    doc.setIn(["steps", i, "title"], title);
  });
}

export function deleteStep(text: string, i: number): string {
  if (i < 0 || i >= stepCount(text)) return text;
  return edit(text, (doc) => {
    stepsOf(doc)?.items.splice(i, 1);
  });
}

export function setStopOnFailure(text: string, i: number, on: boolean): string {
  if (i < 0 || i >= stepCount(text)) return text;
  return edit(text, (doc) => {
    stepsOf(doc);
    if (on) doc.deleteIn(["steps", i, "stopOnFailure"]);
    else doc.setIn(["steps", i, "stopOnFailure"], false);
  });
}

function hasVar(element: string): boolean {
  try {
    return parts(element).some((p) => "var" in p);
  } catch {
    return true; // malformed; never offer it
  }
}

/** The text a placeholder-free element stands for (`$${` read as `${`). */
export function literalText(element: string): string {
  return parts(element)
    .map((p) => ("lit" in p ? p.lit : ""))
    .join("");
}

/** Rust's rule for a variable's default (`one_line` in runbooks/mod.rs): one line, at most 200 characters. */
const MAX_DEFAULT = 200;
function fitsDefault(text: string): boolean {
  return !/[\r\n]/.test(text) && [...text].length <= MAX_DEFAULT;
}

/**
 * Indexes of literal values that directly follow a flag element and contain no placeholder. A value
 * that Rust would refuse as a default (several lines, or over 200 characters) is never offered.
 */
export function variableCandidates(rb: RunbookFile, step: number): number[] {
  const argv = rb.steps[step]?.argv ?? [];
  const out: number[] = [];
  for (let j = 1; j < argv.length; j++) {
    const prev = argv[j - 1]!;
    const el = argv[j]!;
    if (!prev.startsWith("-") || prev.includes("=") || el.startsWith("-") || hasVar(el) || hasVar(prev)) continue;
    if (fitsDefault(literalText(el))) out.push(j);
  }
  return out;
}

export const NAME_RULE = "Use lowercase letters, digits and _ for the name, starting with a letter (40 characters at most).";
export const NAME_RESERVED = "This name is reserved. Pick another.";
export const nameTaken = (name: string) => `There is already a variable named ${name}.`;

export const KEEP_IN_LOOP = "A step that keeps values can't run once for each item.";
export const alreadyLooping = (x: string) => `This step already runs once for each item in ${x}.`;

const secretFieldProblem = (field: string, name: string) => `${field} looks secret, so \${${name}} must be a secret variable.`;
const fieldProblem = (field: string) => `${field} isn't a field name Bridge can read. ${FIELD_RULE}`;

/**
 * Mirror of `check_flow` and the list rules of `check_variables` (src-tauri/src/runbooks/flow.rs, mod.rs).
 * Returns the first refusal worded without its "Step N: " prefix, or null. Every edit that touches
 * keep, forEach or list runs its output through this, so the UI never saves a file Rust refuses.
 */
export function flowProblem(rb: RunbookFile): string | null {
  const vars = rb.variables ?? {};
  const own = (n: string) => (Object.hasOwn(vars, n) ? vars[n] : undefined);
  const cap = (m: string) => m.charAt(0).toUpperCase() + m.slice(1);
  for (const [n, v] of Object.entries(vars)) {
    if (v.list && v.secret) return `Variable ${n}: a list can't be secret.`;
    if (v.list && v.default !== undefined) return `Variable ${n}: a list can't have a default.`;
  }
  const keeperOf = (n: string) => rb.steps.findIndex((s) => s.keep !== undefined && Object.hasOwn(s.keep, n));
  for (const [i, step] of rb.steps.entries()) {
    const uses = usedVariables(step);
    for (const v of uses) {
      const k = keeperOf(v);
      if (k > i) return cap(`\${${v}} is kept by step ${k + 1}, so only later steps can use it.`);
    }
    const each = step.forEach;
    if (each !== undefined) {
      if (own(each)?.list !== true) return "forEach must name a list variable.";
      if (!uses.includes(each)) return cap(`the step must use \${${each}} to run once for each item.`);
    }
    for (const v of uses) {
      if (own(v)?.list === true && each !== v) return cap(`\${${v}} is a list, so only a step that runs once for each item in it can use it.`);
    }
    const keep = step.keep ?? {};
    if (Object.keys(keep).length === 0) continue;
    if (each !== undefined) return KEEP_IN_LOOP;
    for (const [v, field] of Object.entries(keep)) {
      const variable = own(v);
      if (!variable) return cap(`it keeps \${${v}}, which isn't a declared variable.`);
      const k = keeperOf(v);
      if (k >= 0 && k < i) return cap(`\${${v}} is already kept by step ${k + 1}.`);
      if (uses.includes(v)) return cap(`this step uses \${${v}}, so it can't keep it.`);
      if (variable.default !== undefined) return cap(`\${${v}} has a default, so it can't be kept.`);
      if (!isValidField(field)) return fieldProblem(field);
      if (isSecretField(field) && variable.secret !== true) return secretFieldProblem(field, v);
    }
    if (!requestsJson(step.argv)) return "To keep a value, the step must ask for JSON output (-o json, or --json for pac).";
    if (step.stopOnFailure === false) return "A step that keeps values always stops if it fails. Remove stopOnFailure: false.";
  }
  return null;
}

/** Throws the first refusal Rust would give the edited text, so the UI can say it before saving. */
function checked(out: string): string {
  const problem = flowProblem(parse(out) as RunbookFile);
  if (problem) throw new Error(problem);
  return out;
}

/** Inserts `key: value` right after the step's argv (and keep, when present), the order the spec's example uses. */
function placeAfterArgv(doc: Document, stepNode: YAMLMap, key: string, value: unknown): void {
  const after = stepNode.items.reduce((at, p, i) => (isKey(p.key, "argv") || isKey(p.key, "keep") ? i : at), -1);
  const pair = doc.createPair(key, value);
  if (after < 0) stepNode.items.push(pair);
  else stepNode.items.splice(after + 1, 0, pair);
}

function stepNodeAt(doc: Document, step: number): YAMLMap {
  stepsOf(doc);
  const node = doc.getIn(["steps", step], true);
  if (!isMap(node)) throw new Error("That step can't be edited.");
  return node;
}

function checkName(name: string): void {
  if (!isValidName(name)) throw new Error(NAME_RULE);
  if (RESERVED.includes(name)) throw new Error(NAME_RESERVED);
}

export type KeepDef = { name: string; label: string; field: string; list: boolean; secret: boolean };

/**
 * Make `step` keep `field` of its JSON result in variable `name`: a block `keep:` map after argv, the
 * variable declared when new, `stopOnFailure` removed (a keeping step always stops).
 */
export function addKeep(text: string, step: number, def: KeepDef): string {
  checkName(def.name);
  if (!isValidField(def.field)) throw new Error(fieldProblem(def.field));
  const rb = parse(text) as RunbookFile;
  if (!rb.steps?.[step]) return text;
  const vars = rb.variables ?? {};
  const existing = Object.hasOwn(vars, def.name) ? vars[def.name] : undefined;
  const secretField = isSecretField(def.field);
  if (existing) {
    if (existing.default !== undefined) throw new Error(`\${${def.name}} has a default, so it can't be kept.`);
    const k = keptBy(rb, def.name);
    if (k !== null) throw new Error(`\${${def.name}} is already kept by step ${k + 1}.`);
    if (def.list && existing.list !== true) throw new Error(`\${${def.name}} isn't a list.`);
    if (!def.list && existing.list === true) throw new Error(`\${${def.name}} is a list.`);
    if (secretField && existing.secret !== true) throw new Error(secretFieldProblem(def.field, def.name));
  } else if (def.list && (def.secret || secretField)) {
    throw new Error("A list can't be secret.");
  }
  const out = edit(text, (doc) => {
    const fresh = existing ? null : variablesOf(doc);
    const node = stepNodeAt(doc, step);
    node.delete("stopOnFailure");
    const found: unknown = node.get("keep", true);
    let map: YAMLMap;
    if (isMap(found)) map = found;
    else {
      node.delete("keep");
      map = new YAMLMap();
      placeAfterArgv(doc, node, "keep", map);
    }
    map.flow = false;
    map.set(def.name, def.field);
    if (fresh) {
      const variable: RunbookVariable = { label: def.label };
      if (def.list) variable.list = true;
      else if (def.secret || secretField) variable.secret = true;
      addVariable(doc, fresh, def.name, variable);
    }
  });
  return checked(out);
}

/** Stop the step keeping `name`. An emptied `keep` goes too; the variable stays declared. */
export function removeKeep(text: string, step: number, name: string): string {
  const kept = (parse(text) as RunbookFile).steps?.[step]?.keep;
  if (!kept || !Object.hasOwn(kept, name)) return text;
  return edit(text, (doc) => {
    stepsOf(doc);
    doc.deleteIn(["steps", step, "keep", name]);
    const keep = doc.getIn(["steps", step, "keep"], true);
    if (isMap(keep) && keep.items.length === 0) doc.deleteIn(["steps", step, "keep"]);
  });
}

/** Ask the step for JSON: `--json` on pac; on az an existing `-o`/`--output` value becomes json, else `-o json` is added. */
export function addJsonOutput(text: string, step: number): string {
  const argv = (parse(text) as RunbookFile).steps?.[step]?.argv;
  if (!argv || requestsJson(argv)) return text;
  return edit(text, (doc) => {
    stepsOf(doc);
    const seq = doc.getIn(["steps", step, "argv"], true);
    if (!isSeq(seq)) return;
    if (argv[0] === "pac") {
      seq.items.push(quoted("--json"));
      return;
    }
    const eqAt = argv.findIndex((a) => a.startsWith("-o=") || a.startsWith("--output="));
    if (eqAt >= 0) {
      const prefix = argv[eqAt]!.startsWith("--output=") ? "--output=json" : "-o=json";
      seq.items[eqAt] = quoted(prefix);
      return;
    }
    const at = argv.findIndex((a) => a === "-o" || a === "--output");
    if (at >= 0 && at + 1 < argv.length) seq.items[at + 1] = quoted("json");
    else if (at >= 0) seq.items.push(quoted("json"));
    else seq.items.push(quoted("-o"), quoted("json"));
  });
}

/** A step that loops can't keep values, and loops over one list only. Throws the plain reason. */
function canLoopOver(rb: RunbookFile, step: number, list: string): void {
  const s = rb.steps[step]!;
  if (s.keep && Object.keys(s.keep).length > 0) throw new Error(KEEP_IN_LOOP);
  if (s.forEach !== undefined && s.forEach !== list) throw new Error(alreadyLooping(s.forEach));
}

/** Replace a candidate value with an existing variable; a list variable also makes the step run once for each item. */
export function useVariable(text: string, step: number, element: number, name: string): string {
  const rb = parse(text) as RunbookFile;
  const variable = ownVariable({ ...rb, variables: rb.variables ?? {} }, name);
  if (!variable) throw new Error(`There is no variable named ${name}.`);
  if (rb.steps?.[step]?.argv[element] === undefined || !variableCandidates(rb, step).includes(element)) return text;
  if (variable.list === true) canLoopOver(rb, step, name);
  const out = edit(text, (doc) => {
    const node = stepNodeAt(doc, step);
    const argv = node.get("argv", true);
    if (isSeq(argv)) argv.items[element] = quoted(`\${${name}}`);
    if (variable.list === true && !node.has("forEach")) placeAfterArgv(doc, node, "forEach", name);
  });
  return checked(out);
}

export function makeVariable(
  text: string,
  step: number,
  element: number,
  def: { name: string; label: string; resolver?: string; everywhere: boolean; list?: boolean },
): string {
  const rb = parse(text) as RunbookFile;
  checkName(def.name);
  if (rb.variables && Object.hasOwn(rb.variables, def.name)) throw new Error(nameTaken(def.name));
  const clicked = rb.steps[step]?.argv[element];
  if (clicked === undefined || !variableCandidates(rb, step).includes(element)) return text;
  if (def.list) {
    canLoopOver(rb, step, def.name);
    const variable: RunbookVariable = { label: def.label, list: true };
    if (def.resolver) variable.resolver = def.resolver;
    return checked(
      edit(text, (doc) => {
        const vars = variablesOf(doc);
        const node = stepNodeAt(doc, step);
        const argv = node.get("argv", true);
        if (isSeq(argv)) argv.items[element] = quoted(`\${${def.name}}`);
        placeAfterArgv(doc, node, "forEach", def.name);
        addVariable(doc, vars, def.name, variable);
      }),
    );
  }
  const targets: [number, number][] = [];
  rb.steps.forEach((s, si) => {
    if (si !== step && !def.everywhere) return;
    for (const j of variableCandidates(rb, si)) if (s.argv[j] === clicked) targets.push([si, j]);
  });
  const variable: RunbookVariable = { label: def.label, default: literalText(clicked) };
  if (def.resolver) variable.resolver = def.resolver;
  return edit(text, (doc) => {
    const vars = variablesOf(doc);
    stepsOf(doc);
    for (const [s, j] of targets) {
      const argv = doc.getIn(["steps", s, "argv"], true);
      if (isSeq(argv)) argv.items[j] = quoted(`\${${def.name}}`);
    }
    addVariable(doc, vars, def.name, variable);
  });
}
