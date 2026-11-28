import { buildCommand, tableArgs, type FormValues } from "../../lib/argv";
import { friendlyLabel } from "../../lib/labels";
import type { CommandSchema, HistoryEntry, RunbookFile, RunbookVariable } from "../../lib/schema";
import { validate } from "../../lib/validate";
import { escapeLiteral, flagBase, parts, RESERVED, variableNameFor } from "./placeholders";

export type Capture = { title: string; argv: string[]; variables: Record<string, RunbookVariable> };

const MAX_TITLE = 200;

/** First line of the text, trimmed and cut to the 200 characters a title may have. */
function titleFrom(text: string | null | undefined, fallback: string): string {
  const line = (text ?? "").split(/\r?\n/)[0]?.trim() ?? "";
  return (line === "" ? fallback : line).slice(0, MAX_TITLE);
}

function emptyFile(variables: Record<string, RunbookVariable>): RunbookFile {
  return { name: "", variables, steps: [] };
}

/** Adds a unique secret variable named after `flag` and returns its placeholder. */
function secretPlaceholder(flag: string, variables: Record<string, RunbookVariable>, resolver?: string): string {
  const def: RunbookVariable = { label: friendlyLabel(flag), secret: true };
  if (resolver) def.resolver = resolver;
  // Allocate a distinct variable per secret occurrence within a single step capture so repeated
  // flags (e.g. `kubectl create secret --from-literal *** --from-literal ***`) stay independent.
  const base = flagBase(flag);
  let name: string;
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? base : `${base}_${n}`;
    if (!RESERVED.includes(candidate) && !Object.hasOwn(variables, candidate)) {
      name = candidate;
      break;
    }
  }
  variables[name] = def;
  return `\${${name}}`;
}

export function captureFromForm(command: CommandSchema, values: FormValues, asTable: boolean): Capture {
  const built = buildCommand(command, values, { asTable });
  const variables: Record<string, RunbookVariable> = {};
  const argv: string[] = [];
  let flag = "";
  let inSecretRun = false;
  built.argv.forEach((el, i) => {
    const kind = built.kinds[i];
    if (kind === "secret") {
      // A run of secret tokens after one flag is one value, so it becomes one variable.
      if (!inSecretRun) {
        const resolver = command.params.find((p) => p.name === flag)?.resolver;
        argv.push(secretPlaceholder(flag, variables, resolver));
        inSecretRun = true;
      }
      return;
    }
    inSecretRun = false;
    if (kind === "flag") flag = el;
    argv.push(escapeLiteral(el));
  });
  // buildCommand skips empty values, so a required secret left blank would vanish from the step.
  // Optional empty secrets stay out. The table switch's `-o json` or `--json` stays last, as in the form preview.
  const tail = asTable ? (tableArgs(command)?.length ?? 0) : 0;
  const missing: string[] = [];
  const hasFlag = (name: string) => built.argv.some((el, idx) => built.kinds[idx] === "flag" && el === name);
  for (const p of command.params) {
    if (!p.secret || !p.required || p.type === "bool" || hasFlag(p.name)) continue;
    missing.push(p.name, secretPlaceholder(p.name, variables, p.resolver));
  }
  argv.splice(argv.length - tail, 0, ...missing);
  return { title: titleFrom(command.summary, command.id), argv, variables };
}

const REDACTED = "***";

export function captureFromHistory(entry: HistoryEntry, summary: string | null): Capture {
  const variables: Record<string, RunbookVariable> = {};
  const argv: string[] = [];
  const isAzdEnvSet = entry.argv[0] === "azd" && entry.argv[1] === "env" && entry.argv[2] === "set";
  let flag = "";
  let prevPositional = "";
  let inRun = false;
  for (const el of entry.argv) {
    if (el === REDACTED) {
      if (!inRun) {
        const hint = flag || (isAzdEnvSet && prevPositional ? prevPositional : "secret");
        argv.push(secretPlaceholder(hint, variables));
        inRun = true;
      }
      continue;
    }
    inRun = false;
    const eq = el.indexOf("=");
    if (eq > 0 && el.slice(eq + 1) === REDACTED && (el.startsWith("-") || isAzdEnvSet)) {
      const name = el.slice(0, eq);
      argv.push(`${escapeLiteral(name)}=${secretPlaceholder(name, variables)}`);
      flag = "";
      prevPositional = "";
      continue;
    }
    if (el.startsWith("-")) {
      flag = el;
      prevPositional = "";
    } else {
      // A non-flag token consumes the preceding flag (if any), so a later positional `***`
      // won't inherit an unrelated flag name like `-e`.
      if (flag) {
        flag = "";
        prevPositional = "";
      } else {
        prevPositional = el;
      }
    }
    argv.push(escapeLiteral(el));
  }
  return { title: titleFrom(summary, entry.commandId ?? entry.argv.slice(0, 3).join(" ")), argv, variables };
}

/**
 * Makes a capture safe to add to `rb`: renames variables that clash with a different definition,
 * rewrites the argv to match, and drops variables `rb` already has identically.
 */
export function planCapture(rb: RunbookFile, c: Capture): Capture {
  const taken: Record<string, RunbookVariable> = { ...rb.variables };
  const rename = new Map<string, string>();
  const variables: Record<string, RunbookVariable> = {};
  for (const [name, def] of Object.entries(c.variables)) {
    const next = variableNameFor(name, emptyFile(taken), def);
    rename.set(name, next);
    if (Object.hasOwn(taken, next)) continue; // identical, so reuse it
    taken[next] = def;
    variables[next] = def;
  }
  const argv = [...rename].every(([a, b]) => a === b)
    ? c.argv
    : c.argv.map((el) =>
        parts(el)
          .map((p) => ("lit" in p ? escapeLiteral(p.lit) : `\${${rename.get(p.var) ?? p.var}}`))
          .join(""),
      );
  return { title: c.title, argv, variables };
}

/** Whether the form is complete enough to capture. Secret params become variables, so they are not required. */
export function canCapture(command: CommandSchema, values: FormValues): boolean {
  const errors = validate(command, values);
  return !command.params.some((p) => !p.secret && errors[p.name] !== undefined);
}

