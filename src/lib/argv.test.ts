import fixture from "../../tests/fixtures/catalog/keyvault-secret-set.json";
import pacFixture from "../../tests/fixtures/catalog/pac-env-list.json";
import type { CommandSchema } from "./schema";
import {
  argvToValues, buildCommand, canShowTable, displayTokens, exampleToValues, formatForDisplay,
  quotePowerShell, requestsJson, SECRET_MASK, tableArgs, tokenize,
} from "./argv";

const schema = fixture as CommandSchema;
const boolSchema: CommandSchema = {
  ...schema,
  params: [{ name: "--async", aliases: [], type: "bool", required: false, help: "" }],
};

describe("buildCommand", () => {
  test("starts with program and path, skips empty values", () => {
    const b = buildCommand(schema, { "--name": "sql-conn", "--vault-name": "", "--expires": "  " });
    expect(b.argv).toEqual(["az", "keyvault", "secret", "set", "--name", "sql-conn"]);
    expect(b.kinds).toEqual(["program", "path", "path", "path", "flag", "value"]);
  });

  test("keeps param order from the schema, not from input order", () => {
    const b = buildCommand(schema, { "--vault-name": "kv1", "--name": "s1" });
    expect(b.argv.slice(4)).toEqual(["--name", "s1", "--vault-name", "kv1"]);
  });

  test("marks secret values", () => {
    const b = buildCommand(schema, { "--name": "s", "--value": "p@ss word" });
    expect(b.argv.at(-1)).toBe("p@ss word");
    expect(b.kinds.at(-1)).toBe("secret");
  });

  test("bool true emits only the flag, false emits nothing", () => {
    expect(buildCommand(boolSchema, { "--async": true }).argv).toEqual(["az", "keyvault", "secret", "set", "--async"]);
    expect(buildCommand(boolSchema, { "--async": false }).argv).toHaveLength(4);
  });

  test("list values split on whitespace into separate argv items", () => {
    const b = buildCommand(schema, { "--tags": "env=prod  team=ops" });
    expect(b.argv.slice(4)).toEqual(["--tags", "env=prod", "team=ops"]);
    expect(b.kinds.slice(4)).toEqual(["flag", "value", "value"]);
  });

  test("never trims or splits a secret or string value", () => {
    const b = buildCommand(schema, { "--name": " a b " });
    expect(b.argv.at(-1)).toBe(" a b ");
  });

  test("secret list items are marked secret and masked for display", () => {
    const secretListSchema: CommandSchema = {
      ...schema,
      params: [{ name: "--tokens", aliases: [], type: "list", required: false, help: "", secret: true }],
    };
    const b = buildCommand(secretListSchema, { "--tokens": "tok1 tok2" });
    expect(b.argv.slice(4)).toEqual(["--tokens", "tok1", "tok2"]);
    expect(b.kinds.slice(4)).toEqual(["flag", "secret", "secret"]);
    expect(displayTokens(b).slice(4).map((t) => t.text)).toEqual(["--tokens", SECRET_MASK, SECRET_MASK]);
    expect(formatForDisplay(b)).not.toContain("tok1");
    expect(formatForDisplay(b)).not.toContain("tok2");
  });
});

describe("display", () => {
  test("masks secrets and quotes unsafe values for PowerShell", () => {
    const b = buildCommand(schema, { "--name": "my secret", "--value": "x" });
    expect(formatForDisplay(b)).toBe(`az keyvault secret set --name 'my secret' --value ${SECRET_MASK}`);
    expect(formatForDisplay(b, "'<secret>'")).toContain("--value '<secret>'");
    expect(displayTokens(b).map((t) => t.kind)).toEqual(["program", "path", "path", "path", "flag", "value", "flag", "secret"]);
  });

  test("quotePowerShell", () => {
    expect(quotePowerShell("kv-prod.01")).toBe("kv-prod.01");
    expect(quotePowerShell("it's")).toBe("'it''s'");
    expect(quotePowerShell("a,b")).toBe("'a,b'");
    expect(quotePowerShell("$env:X")).toBe("'$env:X'");
    expect(quotePowerShell("@splat")).toBe("'@splat'");
    expect(quotePowerShell("")).toBe("''");
  });

  test("quotePowerShell quotes values that start with a dash", () => {
    // `--%` is PowerShell's stop-parsing token; PS 5.1 splits a bare `-a.b` into two arguments.
    expect(quotePowerShell("--%")).toBe("'--%'");
    expect(quotePowerShell("-a.b")).toBe("'-a.b'");
    expect(quotePowerShell("--weird")).toBe("'--weird'");
    expect(quotePowerShell("a-b")).toBe("a-b");
  });
});

describe("parsing back", () => {
  test("tokenize handles quotes", () => {
    expect(tokenize(`az x --a "hello world" --b 'it' --c plain`)).toEqual(["az", "x", "--a", "hello world", "--b", "it", "--c", "plain"]);
  });

  test("argvToValues inverts buildCommand, resolving aliases", () => {
    const values = { "--name": "s1", "--vault-name": "kv1", "--tags": "a=1 b=2" };
    const b = buildCommand(schema, values);
    expect(argvToValues(schema, b.argv)).toEqual(values);
    expect(argvToValues(schema, ["az", "keyvault", "secret", "set", "-n", "s2"])).toEqual({ "--name": "s2" });
  });

  test("argvToValues drops redacted secrets", () => {
    expect(argvToValues(schema, ["az", "keyvault", "secret", "set", "--value", "***"])).toEqual({});
  });

  test("exampleToValues fills from an example and rejects other commands", () => {
    expect(exampleToValues(schema, schema.examples[0]!.command)).toEqual({
      "--vault-name": "Contoso", "--name": "SecretName", "--value": "hVFkk965BuUv",
    });
    expect(exampleToValues(schema, "az group list")).toBeNull();
  });
});

const groupList: CommandSchema = {
  id: "az group list", cli: "az", path: ["group", "list"], summary: "List resource groups.", examples: [], risk: "low",
  supportsJsonOutput: true,
  params: [{ name: "--tag", aliases: [], type: "string", required: false, help: "" }],
  source: { generatedFrom: "knack", cliVersion: "fixture" },
};

test("asTable appends -o json as two visible argv elements", () => {
  const built = buildCommand(groupList, { "--tag": "env=prod" }, { asTable: true });
  expect(built.argv).toEqual(["az", "group", "list", "--tag", "env=prod", "-o", "json"]);
  expect(built.kinds.slice(-2)).toEqual(["flag", "value"]);
  expect(formatForDisplay(built)).toBe("az group list --tag env=prod -o json");
});

test("without asTable nothing is added", () => {
  expect(buildCommand(groupList, {}).argv).toEqual(["az", "group", "list"]);
  expect(buildCommand(groupList, {}, { asTable: false }).argv).toEqual(["az", "group", "list"]);
});

test("asTable is ignored when the CLI can't print JSON or the command owns -o/--output", () => {
  expect(canShowTable(groupList)).toBe(true);
  const noJson = { ...groupList, supportsJsonOutput: false };
  expect(canShowTable(noJson)).toBe(false);
  expect(buildCommand(noJson, {}, { asTable: true }).argv).toEqual(["az", "group", "list"]);
  const ownOutput = { ...groupList, params: [{ name: "--output-file", aliases: ["-o"], type: "file" as const, required: false, help: "" }] };
  expect(canShowTable(ownOutput)).toBe(false);
  expect(canShowTable({ ...groupList, params: [{ name: "--output", aliases: [], type: "string" as const, required: false, help: "" }] })).toBe(false);
});

test("requestsJson finds -o json or --output json", () => {
  expect(requestsJson(["az", "group", "list", "-o", "json"])).toBe(true);
  expect(requestsJson(["az", "group", "list", "--output", "json"])).toBe(true);
  expect(requestsJson(["az", "group", "list", "-o", "table"])).toBe(false);
  expect(requestsJson(["az", "group", "list", "json"])).toBe(false);
  expect(requestsJson([])).toBe(false);
});

test("argvToValues ignores the -o json that the switch added", () => {
  expect(argvToValues(groupList, ["az", "group", "list", "--tag", "a=b", "-o", "json"])).toEqual({ "--tag": "a=b" });
});

describe("pac --json table switch", () => {
  const pacEnvList = pacFixture as CommandSchema;
  const groupList = { ...schema, id: "az group list", path: ["group", "list"], params: [] } as CommandSchema;

  test("tableArgs: --json for pac commands that have it, -o json for JSON-capable az, else null", () => {
    expect(tableArgs(pacEnvList)).toEqual(["--json"]);
    expect(tableArgs(groupList)).toEqual(["-o", "json"]);
    expect(tableArgs({ ...pacEnvList, params: [] })).toBeNull();
    expect(tableArgs({ ...pacEnvList, params: [{ name: "--json", aliases: [], type: "string", required: false, help: "" }] })).toBeNull();
    expect(canShowTable(pacEnvList)).toBe(true);
  });

  test("the switch adds --json last for pac", () => {
    const built = buildCommand(pacEnvList, { "--filter": "contoso" }, { asTable: true });
    expect(built.argv).toEqual(["pac", "env", "list", "--filter", "contoso", "--json"]);
    expect(built.kinds.at(-1)).toBe("flag");
    expect(formatForDisplay(built)).toBe("pac env list --filter contoso --json");
  });

  test("the switch and the --json box together add --json once", () => {
    const built = buildCommand(pacEnvList, { "--json": true, "--filter": "x" }, { asTable: true });
    expect(built.argv.filter((x) => x === "--json")).toHaveLength(1);
    expect(built.argv.at(-1)).toBe("--json");
    expect(buildCommand(pacEnvList, { "--json": true }).argv).toEqual(["pac", "env", "list", "--json"]);
  });

  test("requestsJson sees pac's --json", () => {
    expect(requestsJson(["pac", "env", "list", "--json"])).toBe(true);
    expect(requestsJson(["az", "group", "list", "--json"])).toBe(false);
  });
});

describe("kubectl and azd -o json table switch", () => {
  const kubectlGet: CommandSchema = {
    id: "kubectl get",
    cli: "kubectl",
    path: ["get"],
    summary: "List Kubernetes resources",
    examples: [],
    risk: "low",
    supportsJsonOutput: true,
    params: [
      { name: "--namespace", aliases: ["-n"], type: "string", required: false, help: "Namespace" },
      { name: "--output", aliases: ["-o"], type: "string", required: false, help: "Output format" },
    ],
    source: { generatedFrom: "help", cliVersion: "1.31.2" },
  };

  test("tableArgs returns -o json even when --output is in params, and asTable replaces it cleanly", () => {
    expect(tableArgs(kubectlGet)).toEqual(["-o", "json"]);
    expect(canShowTable(kubectlGet)).toBe(true);
    const built = buildCommand(kubectlGet, { "--namespace": "apps", "--output": "wide" }, { asTable: true });
    expect(built.argv).toEqual(["kubectl", "get", "--namespace", "apps", "-o", "json"]);
  });
});
