import { SECRET_MASK, type ArgKind, type BuiltCommand } from "../../lib/argv";
import type { RunbookFile, RunbookStep, RunbookVariable } from "../../lib/schema";

export type Part = { lit: string } | { var: string };

const NAME = /^[a-z][a-z0-9_]{0,39}$/;
const NUMBER = /^-\d+(\.\d+)?$/;

/** Mirror of RESERVED in src-tauri/src/runbooks/mod.rs. Keep the two lists identical. */
export const RESERVED: readonly string[] = [
  "path", "home", "pwd", "shell", "user", "temp", "tmp", "ifs", "ps1", "ps4", "args", "input", "host", "error",
  "true", "false", "null", "this", "psitem", "matches", "profile", "pid", "shellid", "lastexitcode",
  "myinvocation", "executioncontext", "foreach", "sender", "event", "ofs", "azure_config_dir", "uid", "euid",
  "ppid", "shellopts", "bashopts", "bash_versinfo", "groups", "random", "seconds", "lineno", "pshome",
  "psculture", "psuiculture", "psversiontable", "psedition", "consolefilename", "nestedpromptlevel",
  "verbose", "debug", "erroraction", "warningaction", "informationaction", "progressaction", "errorvariable",
  "warningvariable", "informationvariable", "outvariable", "outbuffer", "pipelinevariable", "whatif", "confirm",
  "erroractionpreference", "psnativecommandargumentpassing", "verbosepreference", "confirmpreference",
  "psdefaultparametervalues", "epochseconds", "srandom", "bash_argv0", "optind", "funcnest", "iswindows",
  "islinux", "ismacos", "iscoreclr", "switch", "stacktrace", "pscmdlet", "psboundparameters", "psscriptroot",
  "pscommandpath", "psstyle", "enabledexperimentalfeatures", "rb_out", "rb_item", "rb_failed", "rb_total", "rb_status", "kubeconfig", "azd_config_dir",
];

/** Splits one argv element into literals and `${name}` placeholders. `$${` is a literal `${`. */
export function parts(element: string): Part[] {
  const out: Part[] = [];
  const pushLit = (s: string) => {
    const last = out[out.length - 1];
    if (last && "lit" in last) last.lit += s;
    else out.push({ lit: s });
  };
  let rest = element;
  while (rest !== "") {
    if (rest.startsWith("$${")) {
      pushLit("${");
      rest = rest.slice(3);
    } else if (rest.startsWith("${")) {
      const after = rest.slice(2);
      const end = after.indexOf("}");
      if (end < 0) throw new Error("a ${ is never closed.");
      const name = after.slice(0, end);
      if (!NAME.test(name)) throw new Error(`\${${name}} isn't a valid variable name.`);
      out.push({ var: name });
      rest = after.slice(end + 1);
    } else {
      const next = rest.indexOf("$", 1);
      const stop = next < 0 ? rest.length : next;
      pushLit(rest.slice(0, stop));
      rest = rest.slice(stop);
    }
  }
  if (out.length === 0) out.push({ lit: "" });
  return out;
}

/** Writes literal text back so that `parts` reads it as the same literal. */
export function escapeLiteral(text: string): string {
  return text.replaceAll("${", () => "$${");
}

export const isValidName = (name: string): boolean => NAME.test(name);

export function usedVariables(step: RunbookStep): string[] {
  const seen: string[] = [];
  for (const el of step.argv) {
    for (const p of parts(el)) if ("var" in p && !seen.includes(p.var)) seen.push(p.var);
  }
  return seen;
}

/** The declared variable, ignoring inherited keys such as "constructor". */
export function ownVariable(rb: RunbookFile, name: string): RunbookVariable | undefined {
  return Object.hasOwn(rb.variables, name) ? rb.variables[name] : undefined;
}

function labelOf(rb: RunbookFile, name: string): string {
  return ownVariable(rb, name)?.label || name;
}

export function substitute(
  step: RunbookStep,
  rb: RunbookFile,
  values: Record<string, string>,
): { argv: string[] } | { error: string } {
  const argv: string[] = [];
  for (const [index, el] of step.argv.entries()) {
    const ps = parts(el);
    let text = "";
    for (const [i, p] of ps.entries()) {
      if ("lit" in p) {
        text += p.lit;
        continue;
      }
      const v = Object.hasOwn(values, p.var) ? (values[p.var] ?? "") : "";
      if (v === "") return { error: `Fill in ${labelOf(rb, p.var)}.` };
      if (i === 0 && v.startsWith("-") && !NUMBER.test(v)) {
        // argparse would read the value as a flag. Joined to its flag with `=`, it reads as the value.
        const prev = step.argv[index - 1] ?? "";
        const flag = /^--?[A-Za-z][A-Za-z0-9-]*$/.test(prev) ? prev : "--flag";
        return {
          error: `${labelOf(rb, p.var)} can't start with '-' here. To use a value like this, edit the runbook's YAML and write the flag and the value as one item: "${flag}=\${${p.var}}".`,
        };
      }
      text += v;
    }
    argv.push(text);
  }
  return { argv };
}

export function stepBuilt(step: RunbookStep, rb: RunbookFile, values: Record<string, string>): BuiltCommand {
  const argv: string[] = [];
  const kinds: ArgKind[] = [];
  let inPath = false;
  step.argv.forEach((el, index) => {
    const ps = parts(el);
    const secret = ps.some((p) => "var" in p && ownVariable(rb, p.var)?.secret === true);
    let text = "";
    for (const p of ps) {
      if ("lit" in p) text += p.lit;
      else text += (Object.hasOwn(values, p.var) ? values[p.var] : "") || `\${${p.var}}`;
    }
    const first = ps[0];
    const startsLit = first !== undefined && "lit" in first;
    const dashed = startsLit && text.startsWith("-") && !NUMBER.test(text);
    let kind: ArgKind;
    let masked = SECRET_MASK;
    if (secret && ps.length === 2 && first && "lit" in first && first.lit.startsWith("-") && first.lit.endsWith("=")) {
      masked = `${first.lit}${SECRET_MASK}`;
    }
    if (index === 0) {
      kind = "program";
      inPath = true;
    } else if (secret) {
      kind = "secret";
    } else if (dashed) {
      kind = "flag";
      inPath = false;
    } else {
      kind = inPath ? "path" : "value";
    }
    argv.push(secret ? masked : text);
    kinds.push(kind);
  });
  return { argv, kinds };
}

/** Whether two definitions mean the same thing. Compares only the keys that are set. */
export function sameVariable(a: RunbookVariable, b: RunbookVariable): boolean {
  const norm = (v: RunbookVariable) => ({
    label: v.label ?? undefined,
    default: v.default ?? undefined,
    secret: v.secret === true ? true : undefined,
    resolver: v.resolver ?? undefined,
    list: v.list === true ? true : undefined,
  });
  const x = norm(a);
  const y = norm(b);
  return x.label === y.label && x.default === y.default && x.secret === y.secret && x.resolver === y.resolver && x.list === y.list;
}

/** "--vault-name" → "vault_name", then `_2`, `_3` while reserved or taken by a different definition. */
/** "--vault-name" → "vault_name": a valid name before any `_2` suffix (36 characters at most). */
export function flagBase(flag: string): string {
  let base = flag.replace(/^-+/, "").toLowerCase().replace(/[^a-z0-9_]/g, "_");
  if (!/^[a-z]/.test(base)) base = `v_${base}`;
  return base.slice(0, 36);
}

export function variableNameFor(flag: string, rb: RunbookFile, def: RunbookVariable): string {
  const base = flagBase(flag);
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}_${n}`;
    if (RESERVED.includes(name)) continue;
    const existing = ownVariable(rb, name);
    if (existing === undefined || sameVariable(existing, def)) return name;
  }
}
