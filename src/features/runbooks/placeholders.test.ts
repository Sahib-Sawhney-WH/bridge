import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { RunbookFile, RunbookVariable } from "../../lib/schema";
import { parts, RESERVED, stepBuilt, substitute, usedVariables, variableNameFor } from "./placeholders";

const file = (vars: Record<string, RunbookVariable>): RunbookFile => ({ name: "t", variables: vars, steps: [] });

test("parts splits literals and placeholders like Rust", () => {
  expect(parts("--tags=env=${env}")).toEqual([{ lit: "--tags=env=" }, { var: "env" }]);
  expect(parts("${a}${b}")).toEqual([{ var: "a" }, { var: "b" }]);
  expect(parts("cost $${x}")).toEqual([{ lit: "cost ${x}" }]);
  expect(parts("")).toEqual([{ lit: "" }]);
  expect(parts("a$b")).toEqual([{ lit: "a$b" }]);
  expect(() => parts("${open")).toThrow();
  expect(() => parts("${Bad}")).toThrow();
  expect(() => parts("${}")).toThrow();
});

test("usedVariables lists each once, in order", () => {
  expect(usedVariables({ title: "t", argv: ["az", "x", "${b}", "--q=${a}${b}"] })).toEqual(["b", "a"]);
});

test("substitutes per element, never joining", () => {
  const rb = file({ rg: {}, env: {} });
  expect(substitute({ title: "t", argv: ["az", "group", "show", "--name", "${rg}", "--tags=env=${env}"] }, rb, { rg: "a b", env: "p" }))
    .toEqual({ argv: ["az", "group", "show", "--name", "a b", "--tags=env=p"] });
});

test("an empty variable refuses with its label", () => {
  const rb = file({ rg: { label: "Resource group" } });
  const step = { title: "t", argv: ["az", "group", "show", "--name", "${rg}"] };
  expect(substitute(step, rb, { rg: "" })).toEqual({ error: "Fill in Resource group." });
  expect(substitute(step, rb, {})).toEqual({ error: "Fill in Resource group." });
});

test("a value that would read as a flag is refused", () => {
  const rb = file({ n: { label: "Secret name" }, env: {} });
  const step = { title: "t", argv: ["az", "x", "--name", "${n}", "--tags=env=${env}"] };
  expect(substitute(step, rb, { n: "--yes", env: "p" })).toEqual({
    error: `Secret name can't start with '-' here. To use a value like this, edit the runbook's YAML and write the flag and the value as one item: "--name=\${n}".`,
  });
  // The `=` form it suggests takes the same value.
  const joined = { title: "t", argv: ["az", "x", "--name=${n}", "--tags=env=${env}"] };
  expect(substitute(joined, rb, { n: "--yes", env: "p" })).toEqual({ argv: ["az", "x", "--name=--yes", "--tags=env=p"] });
  // Without a flag before it, the message uses a stand-in.
  const bare = { title: "t", argv: ["az", "x", "${n}"] };
  expect(substitute(bare, rb, { n: "-x" })).toMatchObject({ error: expect.stringContaining('"--flag=${n}"') });
  expect(substitute(step, rb, { n: "-5", env: "p" })).toEqual({ argv: ["az", "x", "--name", "-5", "--tags=env=p"] });
  expect(substitute(step, rb, { n: "-1.5", env: "-x" })).toEqual({ argv: ["az", "x", "--name", "-1.5", "--tags=env=-x"] });
});

test("$${ stays a literal", () => {
  expect(substitute({ title: "t", argv: ["az", "x", "--n", "cost $${x}"] }, file({}), {})).toEqual({ argv: ["az", "x", "--n", "cost ${x}"] });
});

test("stepBuilt masks secrets and shows unfilled names", () => {
  const rb = file({ vault: {}, value: { secret: true } });
  const step = { title: "t", argv: ["az", "keyvault", "secret", "set", "--vault-name", "${vault}", "--value", "${value}"] };
  const b = stepBuilt(step, rb, { value: "hunter2" });
  expect(b.kinds).toEqual(["program", "path", "path", "path", "flag", "value", "flag", "secret"]);
  expect(b.argv[5]).toBe("${vault}");
  expect(b.argv[7]).toBe("••••");
  expect(JSON.stringify(b)).not.toContain("hunter2");
  expect(stepBuilt(step, rb, { vault: "kv" }).argv[5]).toBe("kv");
});

test("variableNameFor derives, avoids reserved names and reuses identical definitions", () => {
  const rb = file({ name: { label: "Name" } });
  expect(variableNameFor("--vault-name", rb, {})).toBe("vault_name");
  expect(variableNameFor("--Resource.Group", rb, {})).toBe("resource_group");
  expect(variableNameFor("--path", rb, {})).toBe("path_2");
  expect(variableNameFor("--confirm", rb, {})).toBe("confirm_2");
  expect(variableNameFor("--name", rb, { label: "Name" })).toBe("name");
  expect(variableNameFor("--name", rb, { label: "Other" })).toBe("name_2");
  expect(variableNameFor("-9", rb, {})).toBe("v_9");
  expect(variableNameFor("--constructor", rb, {})).toBe("constructor");
});

test("parts edge cases match Rust", () => {
  expect(parts("$")).toEqual([{ lit: "$" }]);
  expect(parts("a$$")).toEqual([{ lit: "a$$" }]);
  expect(parts("$${")).toEqual([{ lit: "${" }]);
  expect(parts("a$b")).toEqual([{ lit: "a$b" }]);
  expect(() => parts("x${open")).toThrow("never closed");
  expect(() => parts("${}")).toThrow();
});

test("a variable named constructor works", () => {
  const rb = file({ constructor: { label: "Ctor" } });
  const step = { title: "t", argv: ["az", "x", "--n", "${constructor}"] };
  expect(substitute(step, rb, {})).toEqual({ error: "Fill in Ctor." });
  expect(substitute(step, rb, { constructor: "v" })).toEqual({ argv: ["az", "x", "--n", "v"] });
  expect(stepBuilt(step, rb, {}).argv[3]).toBe("${constructor}");
});

test("RESERVED is the same list as Rust's, PowerShell's automatic variables included", () => {
  const rust = readFileSync(resolve(__dirname, "../../../src-tauri/src/runbooks/mod.rs"), "utf8");
  const body = /pub const RESERVED: &\[&str\] = &\[([^\]]*)\];/.exec(rust)?.[1] ?? "";
  const names = [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  expect(names).toEqual([...RESERVED]);
  for (const n of ["iswindows", "islinux", "ismacos", "iscoreclr", "switch", "stacktrace", "pscmdlet", "psboundparameters", "psscriptroot", "pscommandpath"]) {
    expect(RESERVED).toContain(n);
  }
});
