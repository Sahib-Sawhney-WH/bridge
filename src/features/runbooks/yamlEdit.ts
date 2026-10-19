import { Document, isMap, isSeq, parse, parseDocument, Scalar, YAMLMap, YAMLSeq } from "yaml";
import type { RunbookFile, RunbookVariable } from "../../lib/schema";
import type { Capture } from "./capture";
import { isValidName, parts, RESERVED } from "./placeholders";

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

export function makeVariable(
  text: string,
  step: number,
  element: number,
  def: { name: string; label: string; resolver?: string; everywhere: boolean },
): string {
  const rb = parse(text) as RunbookFile;
  if (!isValidName(def.name)) {
    throw new Error(NAME_RULE);
  }
  if (RESERVED.includes(def.name)) throw new Error(NAME_RESERVED);
  if (rb.variables && Object.hasOwn(rb.variables, def.name)) throw new Error(nameTaken(def.name));
  const clicked = rb.steps[step]?.argv[element];
  if (clicked === undefined || !variableCandidates(rb, step).includes(element)) return text;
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
