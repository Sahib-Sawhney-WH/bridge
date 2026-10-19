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
  for (const p of schema.params) {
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
  if (opts.asTable && canShowTable(schema)) {
    push("-o", "flag");
    push("json", "value");
  }
  return { argv, kinds };
}

/**
 * Whether Bridge may add `-o json`: the CLI can print JSON and the command has no `-o`/`--output`
 * of its own, which `-o json` would set instead of the output format.
 */
export function canShowTable(schema: CommandSchema): boolean {
  return schema.supportsJsonOutput && !schema.params.some((p) => [p.name, ...p.aliases].some((n) => n === "-o" || n === "--output"));
}

/** True when argv asks the CLI for JSON output (`-o json` or `--output json`). */
export function requestsJson(argv: string[]): boolean {
  return argv.some((a, i) => (a === "-o" || a === "--output") && argv[i + 1] === "json");
}

export function quotePowerShell(s: string): string {
  // A bare value starting with "-" can read as `--%` (stop parsing) or be split by PS 5.1 (`-a.b`).
  return s !== "" && !s.startsWith("-") && SAFE.test(s) ? s : `'${s.replace(/'/g, "''")}'`;
}

export function displayTokens(built: BuiltCommand): { text: string; kind: ArgKind }[] {
  return built.argv.map((arg, i) => {
    const kind = built.kinds[i] ?? "value";
    if (kind === "secret") return { text: SECRET_MASK, kind };
    return { text: kind === "value" ? quotePowerShell(arg) : arg, kind };
  });
}

export function formatForDisplay(built: BuiltCommand, secretText: string = SECRET_MASK): string {
  return displayTokens(built)
    .map((t) => (t.kind === "secret" ? secretText : t.text))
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
    const p = paramFor(schema, rest[i]!);
    if (!p) continue;
    if (p.type === "bool") {
      values[p.name] = true;
      continue;
    }
    const items: string[] = [];
    while (i + 1 < rest.length && !paramFor(schema, rest[i + 1]!)) {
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
