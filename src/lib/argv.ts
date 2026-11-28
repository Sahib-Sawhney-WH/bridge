import type { CommandSchema, ParamSchema } from "./schema";

export type FormValue = string | boolean;
export type FormValues = Record<string, FormValue>;
export type ArgKind = "program" | "path" | "flag" | "value" | "secret";
export type BuiltCommand = { argv: string[]; kinds: ArgKind[] };

export const SECRET_MASK = "••••";
const REDACTED = new Set(["***", SECRET_MASK]);
// Characters PowerShell treats as plain inside a bare argument.
const SAFE = /^[A-Za-z0-9_\-./:=+%\\]+$/;

export type BuildOptions = { asTable?: boolean };

export function buildCommand(schema: CommandSchema, values: FormValues, opts: BuildOptions = {}): BuiltCommand {
  const argv: string[] = [schema.cli, ...schema.path];
  const kinds: ArgKind[] = ["program", ...schema.path.map((): ArgKind => "path")];
  const push = (text: string, kind: ArgKind) => {
    argv.push(text);
    kinds.push(kind);
  };
  // With the switch on, the table output flag (`--json` on pac, `-o json` on kubectl/azd) is added once, last.
  const extra = opts.asTable ? tableArgs(schema) : null;
  const skipOutputParam = extra?.[0] === "-o" && (schema.cli === "kubectl" || schema.cli === "azd");
  for (const p of schema.params) {
    if (extra?.[0] === "--json" && p.name === "--json") continue;
    if (skipOutputParam && [p.name, ...p.aliases].some((n) => n === "-o" || n === "--output")) continue;
    const v = values[p.name];
    if (v === undefined || v === false) continue;
    if (p.type === "bool") {
      if (v === true) push(p.name, "flag");
      continue;
    }
    const raw = String(v);
    if (raw.trim() === "") continue;
    push(p.name, "flag");
    if (p.type === "list") {
      for (const item of raw.trim().split(/\s+/)) push(item, p.secret ? "secret" : "value");
    } else {
      push(raw, p.secret ? "secret" : "value");
    }
  }
  // Visible argv like any other flag: the preview, the gate and the run all see it.
  extra?.forEach((token, i) => push(token, i === 0 ? "flag" : "value"));
  return { argv, kinds };
}

/**
 * The tokens the table switch adds, or null when the command can't take them.
 * - pac command with a `--json` bool param: `--json`.
 * - kubectl / azd commands that support JSON output: `-o json` (replacing any `-o`/`--output` param).
 * - Other JSON-capable commands with no `-o`/`--output` of their own (az): `-o json`.
 */
export function tableArgs(schema: CommandSchema): string[] | null {
  if (schema.cli === "pac") return schema.params.some((p) => p.name === "--json" && p.type === "bool") ? ["--json"] : null;
  if (schema.cli === "kubectl" || schema.cli === "azd") return schema.supportsJsonOutput ? ["-o", "json"] : null;
  const ownOutput = schema.params.some((p) => [p.name, ...p.aliases].some((n) => n === "-o" || n === "--output"));
  return schema.supportsJsonOutput && !ownOutput ? ["-o", "json"] : null;
}

/** Whether Bridge may add `-o json` (az) or `--json` (pac) for the table switch. */
export function canShowTable(schema: CommandSchema): boolean {
  return tableArgs(schema) !== null;
}

/** True when argv asks the CLI for JSON output: `-o json` / `--output json` / `-o=json` / `--output=json`, or `--json` for pac. */
export function requestsJson(argv: string[]): boolean {
  if (argv[0] === "pac" && argv.includes("--json")) return true;
  return argv.some((a, i) => ((a === "-o" || a === "--output") && argv[i + 1] === "json") || a === "-o=json" || a === "--output=json");
}

export function quotePowerShell(s: string): string {
  // A bare value starting with "-" can read as `--%` (stop parsing) or be split by PS 5.1 (`-a.b`).
  return s !== "" && !s.startsWith("-") && SAFE.test(s) ? s : `'${s.replace(/'/g, "''")}'`;
}

export function displayTokens(built: BuiltCommand): { text: string; kind: ArgKind }[] {
  return built.argv.map((arg, i) => {
    const kind = built.kinds[i] ?? "value";
    if (kind === "secret") return { text: arg.includes(SECRET_MASK) ? arg : SECRET_MASK, kind };
    return { text: kind === "value" ? quotePowerShell(arg) : arg, kind };
  });
}

export function formatForDisplay(built: BuiltCommand, secretText: string = SECRET_MASK): string {
  return displayTokens(built)
    .map((t) => (t.kind === "secret" ? t.text.replace(SECRET_MASK, secretText) : t.text))
    .join(" ");
}

export function tokenize(command: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let inToken = false;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) out.push(current);
      current = "";
      inToken = false;
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (inToken) out.push(current);
  return out;
}

function paramFor(schema: CommandSchema, token: string): ParamSchema | undefined {
  return schema.params.find((p) => p.name === token || p.aliases.includes(token));
}

export function argvToValues(schema: CommandSchema, argv: string[]): FormValues {
  const values: FormValues = {};
  const rest = argv.slice(1 + schema.path.length);
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    const eq = token.startsWith("-") ? token.indexOf("=") : -1;
    if (eq > 0) {
      const flag = token.slice(0, eq);
      const val = token.slice(eq + 1);
      const p = paramFor(schema, flag);
      if (!p) continue;
      if (p.type === "bool") {
        values[p.name] = !["false", "0", "f"].includes(val.toLowerCase());
      } else if (val !== "" && !REDACTED.has(val)) {
        values[p.name] = val;
      }
      continue;
    }
    const p = paramFor(schema, token);
    if (!p) continue;
    if (p.type === "bool") {
      values[p.name] = true;
      continue;
    }
    const items: string[] = [];
    while (i + 1 < rest.length && !paramFor(schema, rest[i + 1]!.split("=")[0]!)) {
      items.push(rest[++i]!);
      if (p.type !== "list") break;
    }
    const value = items.join(" ");
    if (value !== "" && !REDACTED.has(value)) values[p.name] = value;
  }
  return values;
}

export function exampleToValues(schema: CommandSchema, command: string): FormValues | null {
  const tokens = tokenize(command);
  const prefix = [schema.cli, ...schema.path];
  if (!prefix.every((part, i) => tokens[i] === part)) return null;
  return argvToValues(schema, tokens);
}
