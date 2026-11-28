import fixture from "../../../tests/fixtures/catalog/keyvault-secret-set.json";
import pacFixture from "../../../tests/fixtures/catalog/pac-env-list.json";
import snapshot from "../../../tests/fixtures/catalog/snapshot/az-fixture.json";
import type { CommandSchema, HistoryEntry, RunbookFile } from "../../lib/schema";
import { canCapture, captureFromForm, captureFromHistory, planCapture } from "./capture";

const schema = fixture as CommandSchema;
const rb = (variables: RunbookFile["variables"]): RunbookFile => ({ name: "t", variables, steps: [] });
const entry = (argv: string[], commandId: string | null = "az x"): HistoryEntry => ({
  id: 1, ts: 0, cli: "az", commandId, argv, context: {}, exitCode: 0, durationMs: 1,
});

test("form capture turns secret params into secret variables", () => {
  const c = captureFromForm(schema, { "--name": "s", "--vault-name": "kv", "--value": "hunter2" }, false);
  expect(c.argv).toEqual(["az", "keyvault", "secret", "set", "--name", "s", "--vault-name", "kv", "--value", "${value}"]);
  expect(c.variables).toEqual({ value: { label: "Value", secret: true } });
  expect(c.title).toBe(schema.summary);
  expect(JSON.stringify(c)).not.toContain("hunter2");
});

test("form capture escapes literal ${ and takes the resolver from the param", () => {
  const withResolver: CommandSchema = { ...schema, params: schema.params.map((p) => (p.name === "--value" ? { ...p, resolver: "r" } : p)) };
  const c = captureFromForm(withResolver, { "--name": "a${b}", "--value": "x" }, false);
  expect(c.argv).toContain("a$${b}");
  expect(c.variables.value).toEqual({ label: "Value", secret: true, resolver: "r" });
});

test("form capture keeps -o json from the table switch", () => {
  const list = (snapshot as unknown as { commands: CommandSchema[] }).commands.find((x) => x.id === "az group list")!;
  const c = captureFromForm(list, {}, true);
  expect(c.argv.slice(-2)).toEqual(["-o", "json"]);
});

test("a pac step keeps --json last after a missing required secret", () => {
  const pac: CommandSchema = {
    ...(pacFixture as CommandSchema),
    params: [...(pacFixture as CommandSchema).params, { name: "--client-secret", aliases: [], type: "string", required: true, secret: true, help: "" }],
  };
  const c = captureFromForm(pac, {}, true);
  expect(c.argv.at(-1)).toBe("--json");
  expect(c.argv.at(-2)).toBe("${client_secret}");
});

test("capture titles are the first line, trimmed, at most 200 characters", () => {
  expect(captureFromForm({ ...schema, summary: "  First line  \nsecond line" }, {}, false).title).toBe("First line");
  expect(captureFromForm({ ...schema, summary: "x".repeat(300) }, {}, false).title).toHaveLength(200);
  expect(captureFromForm({ ...schema, summary: "" }, {}, false).title).toBe("az keyvault secret set");
  expect(captureFromHistory(entry(["az", "x"]), "A\nB").title).toBe("A");
  expect(captureFromHistory(entry(["az", "x"], "az group list"), null).title).toBe("az group list");
});

test("history capture turns *** into secret variables", () => {
  const a = captureFromHistory(entry(["az", "ad", "sp", "create", "--password", "***", "--name", "n"]), "S");
  expect(a.argv).toEqual(["az", "ad", "sp", "create", "--password", "${password}", "--name", "n"]);
  expect(a.variables).toEqual({ password: { label: "Password", secret: true } });
  const b = captureFromHistory(entry(["az", "login", "--client-secret=***"]), null);
  expect(b.argv).toEqual(["az", "login", "--client-secret=${client_secret}"]);
  expect(b.variables).toEqual({ client_secret: { label: "Client secret", secret: true } });

  const c = captureFromHistory(entry(["kubectl", "create", "secret", "generic", "s", "--from-literal", "***", "--from-literal", "***"], "kubectl create secret generic"), null);
  expect(c.argv).toEqual(["kubectl", "create", "secret", "generic", "s", "--from-literal", "${from_literal}", "--from-literal", "${from_literal_2}"]);
  expect(Object.keys(c.variables)).toEqual(["from_literal", "from_literal_2"]);

  const d = captureFromHistory(entry(["azd", "env", "set", "-e", "prod", "API_KEY", "***"], "azd env set"), null);
  expect(d.argv).toEqual(["azd", "env", "set", "-e", "prod", "API_KEY", "${api_key}"]);
  expect(d.variables).toEqual({ api_key: { label: "API key", secret: true } });
});

test("planCapture reuses identical variables and renames clashes", () => {
  const c = { title: "t", argv: ["az", "x", "--value", "${value}"], variables: { value: { label: "Value", secret: true } } };
  const same = planCapture(rb({ value: { label: "Value", secret: true } }), c);
  expect(same.variables).toEqual({});
  expect(same.argv).toEqual(c.argv);

  const clash = planCapture(rb({ name: { label: "Name" } }), {
    title: "t",
    argv: ["az", "x", "--name", "${name}", "--tags=a=${name}"],
    variables: { name: { secret: true } },
  });
  expect(clash.variables).toEqual({ name_2: { secret: true } });
  expect(clash.argv).toEqual(["az", "x", "--name", "${name_2}", "--tags=a=${name_2}"]);
});

test("planCapture compares only defined keys, so absent and null optionals match", () => {
  const existing = { label: "Value", secret: true, default: null, resolver: null } as unknown as RunbookFile["variables"][string];
  const c = { title: "t", argv: ["az", "x", "--value", "${value}"], variables: { value: { label: "Value", secret: true } } };
  expect(planCapture(rb({ value: existing }), c).variables).toEqual({});
  // The shape Rust really sends: the optional keys are simply absent.
  const plan = planCapture(rb({ value: { label: "Value", secret: true } }), c);
  expect(plan.variables).toEqual({});
  expect(plan.argv).toEqual(["az", "x", "--value", "${value}"]);
});

test("canCapture ignores missing secret params", () => {
  const required: CommandSchema = { ...schema, params: schema.params.map((p) => (p.name === "--value" ? { ...p, required: true } : p)) };
  expect(canCapture(required, { "--name": "s", "--vault-name": "kv" })).toBe(true);
  expect(canCapture(required, { "--vault-name": "kv" })).toBe(false);
});

test("form capture keeps a required secret the user left empty", () => {
  const required: CommandSchema = { ...schema, params: schema.params.map((p) => (p.name === "--value" ? { ...p, required: true } : p)) };
  const c = captureFromForm(required, { "--name": "s", "--vault-name": "kv" }, false);
  expect(c.argv.slice(-2)).toEqual(["--value", "${value}"]);
  expect(c.variables.value?.secret).toBe(true);
});

test("an optional empty secret is not added, and -o json stays last", () => {
  const optional = captureFromForm(schema, { "--name": "s", "--vault-name": "kv" }, false);
  expect(optional.argv).not.toContain("--value");
  expect(optional.variables).toEqual({});

  const required: CommandSchema = { ...schema, params: schema.params.map((p) => (p.name === "--value" ? { ...p, required: true } : p)) };
  const c = captureFromForm(required, { "--name": "s", "--vault-name": "kv" }, true);
  expect(c.argv.slice(-4)).toEqual(["--value", "${value}", "-o", "json"]);
});
