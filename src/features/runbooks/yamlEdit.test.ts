import { parse } from "yaml";
import commented from "../../../tests/fixtures/runbooks/commented.yaml?raw";
import type { RunbookFile } from "../../lib/schema";
import { FIELD_RULE } from "./keep";
import {
  addJsonOutput, addKeep, addStep, deleteStep, flowProblem, makeVariable, moveStep, NAME_RESERVED, NAME_RULE, removeKeep, renameStep,
  setStopOnFailure, useVariable, variableCandidates,
} from "./yamlEdit";

const comments = (text: string) => text.split("\n").flatMap((l) => l.match(/#.*$/) ?? []);
const topKeys = (text: string) => Object.keys(parse(text) as object);
const stepKeys = (text: string) => (parse(text) as RunbookFile).steps.map((s) => Object.keys(s));
const titles = (text: string) => (parse(text) as RunbookFile).steps.map((s) => s.title);

// Git may check the fixture out with CRLF. Normalise to LF here; CRLF has its own test.
const lf = commented.replace(/\r\n/g, "\n");

test("an unchanged document round-trips byte for byte", () => {
  expect(renameStep(lf, 0, "Set the new version")).toBe(lf);
  expect(setStopOnFailure(lf, 1, false)).toBe(lf); // already false: a real rewrite that changes nothing
});

test("a CRLF file stays CRLF", () => {
  const crlf = lf.replace(/\n/g, "\r\n");
  expect(setStopOnFailure(crlf, 1, false)).toBe(crlf);
  expect(renameStep(crlf, 1, "Renamed")).not.toMatch(/[^\r]\n/);
});

test("a commented file keeps its comments and key order through every edit", () => {
  let t = moveStep(lf, 0, 2); // A to the end: B, C, A
  expect(titles(t)).toEqual(["List versions", "Show the secret", "Set the new version"]);
  expect(comments(t)).toEqual([
    "# Rotation runbook. Owned by the platform team.", "# shown in the palette", "# The production vault.", "# never stored",
    "# Step B: read-only check.", "# cheap", "# Step C: tidy up.", "# Step A: writes the new version.", "# End of file.",
  ]);

  t = renameStep(t, 0, "List every version");
  expect(t).toContain("  - title: List every version # cheap\n"); // the inline comment stays on its line

  t = setStopOnFailure(t, 0, true); // B: key removed
  t = setStopOnFailure(t, 2, false); // A: key added last
  expect(stepKeys(t)).toEqual([["title", "argv"], ["title", "argv"], ["title", "argv", "stopOnFailure"]]);

  t = makeVariable(t, 0, 7, { name: "secret_name", label: "Secret name", everywhere: true });
  expect(t).toContain("  secret_name: { label: Secret name, default: app-key }\n");
  expect((parse(t) as RunbookFile).steps.every((s) => s.argv.includes("${secret_name}") && !s.argv.includes("app-key"))).toBe(true);
  expect(t).toContain('"--name", "${secret_name}"'); // double-quoted like its neighbours, on the same line

  t = deleteStep(t, 1); // C goes, and its comment with it
  expect(titles(t)).toEqual(["List every version", "Set the new version"]);
  expect(comments(t)).toEqual([
    "# Rotation runbook. Owned by the platform team.", "# shown in the palette", "# The production vault.", "# never stored",
    "# Step B: read-only check.", "# cheap", "# Step A: writes the new version.", "# End of file.",
  ]);
  expect(topKeys(t)).toEqual(["name", "description", "variables", "steps"]);
  expect(Object.keys((parse(t) as RunbookFile).variables)).toEqual(["vault", "value", "secret_name"]);
  expect(t).toContain("\n\nvariables:\n"); // blank lines between sections are kept
});

test("moving the first step carries the comment above it", () => {
  const t = moveStep(lf, 0, 1);
  expect(t).toMatch(/# Step B: read-only check\.\n {2}- title: List versions[\s\S]*# Step A: writes the new version\.\n {2}- title: Set the new version/);
});

test("addStep writes block steps with a flow argv and turns empty flow collections into blocks", () => {
  const t = addStep("name: 'Ops'\nsteps: []\n", {
    title: "List resource groups",
    argv: ["az", "keyvault", "secret", "set", "--value", "${value}"],
    variables: { value: { label: "Value", secret: true } },
  });
  expect(t).toBe(
    "name: 'Ops'\n" +
      "variables:\n  value: { label: Value, secret: true }\n" +
      "steps:\n  - title: List resource groups\n" +
      '    argv: [ "az", "keyvault", "secret", "set", "--value", "${value}" ]\n',
  );
});

test("addStep appends to a commented file and fills an empty variables flow map", () => {
  const t = addStep(lf, { title: "Another", argv: ["az", "group", "list"], variables: { rg: { label: "Rg" } } });
  expect(titles(t)).toEqual(["Set the new version", "List versions", "Show the secret", "Another"]);
  expect(Object.keys((parse(t) as RunbookFile).variables)).toEqual(["vault", "value", "rg"]);
  expect(comments(t)).toEqual(comments(lf));
  const e = addStep("name: x\nvariables: {}\nsteps: []\n", { title: "T", argv: ["az", "group", "list"], variables: { rg: { label: "Rg" } } });
  expect(e).toBe('name: x\nvariables:\n  rg: { label: Rg }\nsteps:\n  - title: T\n    argv: [ "az", "group", "list" ]\n');
});

test("out-of-range edits leave the text alone", () => {
  expect(moveStep(lf, 5, 0)).toBe(lf);
  expect(deleteStep(lf, 9)).toBe(lf);
  expect(renameStep(lf, -1, "x")).toBe(lf);
  expect(setStopOnFailure(lf, 9, false)).toBe(lf);
});

test("a malformed document throws instead of being rewritten", () => {
  expect(() => renameStep("name: [unclosed\nsteps: []\n", 0, "x")).toThrow();
});

test("making a variable in one step leaves the other steps alone", () => {
  const t = makeVariable(lf, 1, 7, { name: "n", label: "N", resolver: "keyvault-secret", everywhere: false });
  const rb = parse(t) as RunbookFile;
  expect(rb.steps[1]!.argv[7]).toBe("${n}");
  expect(rb.steps[0]!.argv[7]).toBe("app-key");
  expect(rb.variables.n).toEqual({ label: "N", default: "app-key", resolver: "keyvault-secret" });
});

test("only literal values after a flag are candidates", () => {
  const rb = parse(lf) as RunbookFile;
  expect(variableCandidates(rb, 0)).toEqual([7]); // "app-key"; not path tokens, flags or ${...}
});

test("a value Rust would refuse as a default is not a candidate", () => {
  const rb = (value: string): RunbookFile => ({ name: "t", variables: {}, steps: [{ title: "s", argv: ["az", "x", "--v", value] }] });
  expect(variableCandidates(rb("a".repeat(200)), 0)).toEqual([3]);
  // 200 characters, more UTF-16 units: Rust counts characters.
  expect(variableCandidates(rb("😀".repeat(200)), 0)).toEqual([3]);
  expect(variableCandidates(rb("a".repeat(201)), 0)).toEqual([]);
  expect(variableCandidates(rb("line1\nline2"), 0)).toEqual([]);
  expect(variableCandidates(rb("a\rb"), 0)).toEqual([]);
  // makeVariable leaves such a value alone instead of producing a file Rust refuses.
  const text = `name: t\nsteps:\n  - title: s\n    argv: [ "az", "x", "--v", "${"a".repeat(201)}" ]\n`;
  expect(makeVariable(text, 0, 3, { name: "v", label: "V", everywhere: true })).toBe(text);
});

test("makeVariable refuses a taken, malformed or reserved name", () => {
  const def = (name: string) => ({ name, label: "L", everywhere: true });
  expect(() => makeVariable(lf, 0, 7, def("vault"))).toThrow("There is already a variable named vault.");
  expect(() => makeVariable(lf, 0, 7, def("Bad-Name"))).toThrow(/lowercase/);
  expect(() => makeVariable(lf, 0, 7, def("path"))).toThrow(/reserved/);
});

// ---- Part C2: keep, JSON output, lists and loops ----

const valid = (text: string) => expect(flowProblem(parse(text) as RunbookFile)).toBeNull();
const jsonStep = addJsonOutput(lf, 2); // "Show the secret", the last step, now asks for JSON
const kd = (name: string, over: object = {}) => ({ name, label: "L", field: "id", list: false, secret: false, ...over });

test("addKeep keeps comments and writes the spec's block shape", () => {
  const t = addKeep(jsonStep, 2, { name: "env", label: "Environment", field: "EnvironmentId", list: false, secret: false });
  expect(comments(t)).toEqual(comments(lf));
  expect(t).toContain('"-o", "json" ]\n    keep:\n      env: EnvironmentId\n\n# End of file.');
  expect(t).toContain("  env: { label: Environment }\n");
  valid(t);
  const l = addKeep(jsonStep, 2, kd("ids", { list: true }));
  expect(l).toContain("  ids: { label: L, list: true }\n");
  valid(l);
  const s = addKeep(jsonStep, 2, kd("tok", { field: "accessToken", secret: true }));
  expect(s).toContain("  tok: { label: L, secret: true }\n");
  valid(s);
  // A secret-looking field makes a new variable secret by itself.
  expect(addKeep(jsonStep, 2, kd("tok", { field: "accessToken" }))).toBe(s);
  expect(() => addKeep(jsonStep, 2, kd("tok", { field: "accessToken", list: true }))).toThrow("A list can't be secret.");
});

test("addKeep drops stopOnFailure when it keeps", () => {
  const mid = addKeep(addJsonOutput(lf, 1), 1, kd("env"));
  expect(stepKeys(mid)[1]).toEqual(["title", "argv", "keep"]); // stopOnFailure: false is gone
  valid(mid);
});

const base =
  'name: T\nvariables:\n  a: { label: A }\n  d: { label: D, default: x }\n  m: { label: M, list: true }\n  s: { label: S }\nsteps:\n  - title: One\n    argv: [ "az", "x", "-o", "json" ]\n    keep:\n      a: id\n  - title: Two\n    argv: [ "az", "y", "-o", "json" ]\n';

test("addKeep into an existing variable adds only the pair, and refuses conflicts", () => {
  expect(addKeep(base, 1, kd("s"))).toBe(base + "    keep:\n      s: id\n");
  expect(addKeep(base, 0, kd("m", { list: true }))).toContain("      a: id\n      m: id\n");
  expect(() => addKeep(base, 1, kd("d"))).toThrow("${d} has a default, so it can't be kept.");
  expect(() => addKeep(base, 1, kd("a"))).toThrow("${a} is already kept by step 1.");
  expect(() => addKeep(base, 1, kd("s", { list: true }))).toThrow("${s} isn't a list.");
  expect(() => addKeep(base, 1, kd("m"))).toThrow("${m} is a list.");
  expect(() => addKeep(base, 1, kd("s", { field: "clientSecret" }))).toThrow("clientSecret looks secret, so ${s} must be a secret variable.");
  expect(() => addKeep(base, 1, kd("Bad"))).toThrow(NAME_RULE);
  expect(() => addKeep(base, 1, kd("path"))).toThrow(NAME_RESERVED);
  expect(() => addKeep(base, 1, kd("n", { field: "a..b" }))).toThrow(FIELD_RULE);
});

test("addKeep refuses what Rust would refuse at load", () => {
  // The step doesn't ask for JSON.
  expect(() => addKeep(lf, 2, kd("v"))).toThrow("To keep a value, the step must ask for JSON output (-o json, or --json for pac).");
  // The variable is used by this step or an earlier one.
  const used = 'name: T\nvariables:\n  v: { label: V }\nsteps:\n  - title: One\n    argv: [ "az", "x", "--n", "${v}" ]\n  - title: Two\n    argv: [ "az", "y", "-o", "json" ]\n';
  expect(() => addKeep(used, 1, kd("v"))).toThrow("${v} is kept by step 2, so only later steps can use it.");
  const self = 'name: T\nvariables:\n  v: { label: V }\nsteps:\n  - title: One\n    argv: [ "az", "x", "--n", "${v}", "-o", "json" ]\n';
  expect(() => addKeep(self, 0, kd("v"))).toThrow("This step uses ${v}, so it can't keep it.");
  // The step loops.
  const loop = 'name: T\nvariables:\n  m: { label: M, list: true }\nsteps:\n  - title: One\n    argv: [ "az", "x", "--n", "${m}", "-o", "json" ]\n    forEach: m\n';
  expect(() => addKeep(loop, 0, kd("v"))).toThrow("A step that keeps values can't run once for each item.");
});

test("removeKeep removes the pair and an empty keep", () => {
  const two = addKeep(addKeep(jsonStep, 2, kd("a")), 2, kd("b", { field: "name" }));
  expect(two).toContain("    keep:\n      a: id\n      b: name\n");
  const one = removeKeep(two, 2, "a");
  expect(one).toContain("    keep:\n      b: name\n");
  expect(one).toContain("  a: { label: L }\n"); // the variable stays
  const none = removeKeep(one, 2, "b");
  expect(stepKeys(none)[2]).toEqual(["title", "argv"]);
  expect(none).not.toContain("keep");
  expect(comments(none)).toEqual(comments(lf));
  expect(removeKeep(none, 2, "b")).toBe(none);
  valid(none);
});

test("addJsonOutput", () => {
  const pac =
    'name: T\nsteps:\n  - title: P\n    argv: [ "pac", "admin", "list" ]\n  - title: Q\n    argv: [ "az", "group", "list", "-o", "table", "--x", "1" ]\n  - title: R\n    argv: [ "az", "group", "list" ]\n  - title: S\n    argv: [ "az", "group", "list", "--output", "json" ]\n  - title: U\n    argv: [ "az", "group", "list", "--output" ]\n';
  const argv = (t: string, i: number) => (parse(t) as RunbookFile).steps[i]!.argv;
  expect(argv(addJsonOutput(pac, 0), 0)).toEqual(["pac", "admin", "list", "--json"]);
  expect(argv(addJsonOutput(pac, 1), 1)).toEqual(["az", "group", "list", "-o", "json", "--x", "1"]);
  expect(argv(addJsonOutput(pac, 2), 2)).toEqual(["az", "group", "list", "-o", "json"]);
  expect(argv(addJsonOutput(pac, 4), 4)).toEqual(["az", "group", "list", "--output", "json"]);
  expect(addJsonOutput(pac, 3)).toBe(pac);
  expect(addJsonOutput(pac, 9)).toBe(pac);
  expect(addJsonOutput(pac, 2)).toContain('argv: [ "az", "group", "list", "-o", "json" ]\n');
  expect(comments(addJsonOutput(lf, 0))).toEqual(comments(lf));
});

const loopBase =
  'name: T\nvariables:\n  g: { label: G, default: team }\n  m: { label: M, list: true }\n  n: { label: N }\nsteps:\n  - title: One\n    argv: [ "az", "x", "--user", "alice", "--g", "team" ]\n    stopOnFailure: false\n  - title: Two\n    argv: [ "az", "y", "--user", "bob", "-o", "json" ]\n    keep:\n      n: id\n';

test("useVariable sets forEach for a list and refuses a keeping step", () => {
  const t = useVariable(loopBase, 0, 3, "m");
  expect(t).toContain('argv: [ "az", "x", "--user", "${m}", "--g", "team" ]\n    forEach: m\n    stopOnFailure: false\n');
  valid(t);
  const plain = useVariable(loopBase, 0, 5, "g");
  expect(plain).toContain('"--g", "${g}" ]\n    stopOnFailure: false');
  expect(stepKeys(plain)[0]).toEqual(["title", "argv", "stopOnFailure"]);
  expect(() => useVariable(loopBase, 1, 3, "m")).toThrow("A step that keeps values can't run once for each item.");
  const other = loopBase.replace("  n: { label: N }", "  n: { label: N }\n  k: { label: K, list: true }");
  expect(() => useVariable(useVariable(other, 0, 3, "m"), 0, 5, "k")).toThrow("This step already runs once for each item in m.");
  expect(() => useVariable(loopBase, 0, 3, "nope")).toThrow("There is no variable named nope.");
  expect(useVariable(loopBase, 0, 2, "g")).toBe(loopBase); // a flag is not a candidate
});

test("useVariable refuses a variable a later step keeps", () => {
  expect(() => useVariable(loopBase, 0, 3, "n")).toThrow("${n} is kept by step 2, so only later steps can use it.");
  const later =
    'name: T\nvariables:\n  n: { label: N }\nsteps:\n  - title: One\n    argv: [ "az", "y", "-o", "json" ]\n    keep:\n      n: id\n  - title: Two\n    argv: [ "az", "x", "--user", "bob" ]\n';
  valid(useVariable(later, 1, 3, "n"));
});

test("a value can become a list the step runs over", () => {
  const t = makeVariable(loopBase, 0, 3, { name: "people", label: "People", everywhere: true, list: true });
  expect(t).toContain("  people: { label: People, list: true }\n");
  expect(t).not.toContain("default: alice");
  expect(t).toContain('"--user", "${people}", "--g", "team" ]\n    forEach: people\n    stopOnFailure: false\n');
  expect((parse(t) as RunbookFile).steps[1]!.argv).toEqual(["az", "y", "--user", "bob", "-o", "json"]);
  valid(t);
  expect(() => makeVariable(loopBase, 1, 3, { name: "people", label: "P", everywhere: false, list: true })).toThrow(
    "A step that keeps values can't run once for each item.",
  );
  const first = makeVariable(loopBase.replace("    stopOnFailure: false\n", ""), 0, 5, { name: "grp", label: "G", everywhere: false, list: true });
  expect(() => makeVariable(first, 0, 3, { name: "p2", label: "P", everywhere: false, list: true })).toThrow(
    "This step already runs once for each item in grp.",
  );
});

test("a CRLF file stays CRLF through the new edits", () => {
  const crlf = (t: string) => t.replace(/\n/g, "\r\n");
  const j = addJsonOutput(crlf(lf), 2);
  const k = addKeep(j, 2, kd("env"));
  const u = useVariable(crlf(loopBase), 0, 3, "m");
  const m = makeVariable(crlf(loopBase), 0, 3, { name: "people", label: "P", everywhere: false, list: true });
  const r = removeKeep(k, 2, "env");
  for (const t of [j, k, u, m, r]) expect(t).not.toMatch(/[^\r]\n/);
  expect(k).toContain("    keep:\r\n      env: id\r\n");
});
