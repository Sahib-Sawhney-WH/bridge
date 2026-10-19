import { parse } from "yaml";
import commented from "../../../tests/fixtures/runbooks/commented.yaml?raw";
import type { RunbookFile } from "../../lib/schema";
import { addStep, deleteStep, makeVariable, moveStep, renameStep, setStopOnFailure, variableCandidates } from "./yamlEdit";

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
