import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import groups from "../../../tests/fixtures/resolvers/az-group-list.json";
import members from "../../../tests/fixtures/runbooks/outputs/az-ad-group-member-list.json";
import create from "../../../tests/fixtures/runbooks/outputs/pac-admin-create.json";
import type { RunbookFile } from "../../lib/schema";
import {
  extractList, extractOne, FIELD_RULE, fieldValue, isSecretField, isValidField, keptBy, listItems, maskedColumns,
  SECRET_FIELD_WORDS, secretKeptFields, suggestKeepName,
} from "./keep";

type Obj = Record<string, unknown>;
const rows = (v: unknown) => v as Obj[];

test("one value from an object", () => {
  expect(extractOne([create as Obj], "EnvironmentId")).toEqual({ value: "6a2f1c0e-0000-4000-8000-00000000c2e1" });
});

test("several rows, none, nested, objects and no JSON", () => {
  expect(extractOne(rows(groups), "name")).toEqual({ error: "Expected one name, found 3." });
  expect(extractOne([], "name")).toEqual({ error: "Expected one name, found none." });
  expect(extractOne([{ a: { b: { c: 1 } } }], "a.b.c")).toEqual({ value: "1" });
  expect(extractOne([{ a: { b: {} } }], "a.b")).toEqual({ error: "a.b is not a single value." });
  expect(extractOne([{ a: [1] }], "a")).toEqual({ error: "a is not a single value." });
  expect(extractOne([{ name: "" }], "name")).toEqual({ error: "Expected one name, found none." });
  expect(extractOne([{ name: "  " }], "name")).toEqual({ value: "  " });
  expect(extractOne([{ a: "  " }, { a: "x" }], "a")).toEqual({ error: "Expected one a, found 2." });
  expect(extractOne([{ name: null }], "name")).toEqual({ error: "Expected one name, found none." });
  expect(extractOne([create as Obj], "environmentid")).toEqual({ error: "Expected one environmentid, found none." });
  expect(extractOne([{ ok: true }], "ok")).toEqual({ value: "true" });
  expect(extractOne([{ n: 0 }], "n")).toEqual({ value: "0" });
  expect(extractOne(null, "name")).toEqual({ error: "This step's result wasn't JSON, so Bridge couldn't keep name." });
  expect(extractOne(null, "name", "notList")).toEqual({ error: "This step's result isn't a list of objects, so Bridge couldn't keep name." });
});

test("fields walk own keys exactly and never mis-split", () => {
  expect(fieldValue({ "a.b": 1, a: { b: 2 } }, "a.b")).toBe(2);
  expect(fieldValue({ "a.b": 1 }, "a.b")).toBeUndefined();
  expect(fieldValue(JSON.parse('{"__proto__": 1}') as Obj, "constructor")).toBeUndefined();
  expect(fieldValue({}, "toString")).toBeUndefined();
  expect(fieldValue({ a: "x" }, "a.b")).toBeUndefined();
});

test("field paths match Rust", () => {
  for (const ok of ["EnvironmentId", "properties.id", "@odata-type", "a_b.c-d.e1", "a".repeat(100)]) expect(isValidField(ok)).toBe(true);
  for (const bad of ["", "a..b", ".a", "a.", "a b", "a$b", "a[0]", "a.b(", "a".repeat(101)]) expect(isValidField(bad)).toBe(false);
  expect(FIELD_RULE).toBe("Use letters, digits, _, @ and -, with dots between nested names.");
});

test("a list keeps non-empty values in row order", () => {
  expect(extractList(rows(members), "userPrincipalName")).toEqual({
    items: ["avery@fabrikam.example", "casey@fail.example", "rowan@fabrikam.example"],
  });
  expect(extractList([], "userPrincipalName")).toEqual({ error: "Found no userPrincipalName values." });
  expect(extractList([{ a: { b: 1 } }], "a")).toEqual({ error: "a is not a single value." });
  expect(extractList([{ a: " x \n\n y " }], "a")).toEqual({ items: ["x", "y"] });
  expect(extractList(null, "a")).toEqual({ error: "This step's result wasn't JSON, so Bridge couldn't keep a." });
});

test("list items are trimmed and blank lines dropped", () => {
  expect(listItems("a\r\n  b \n\n")).toEqual(["a", "b"]);
  expect(listItems("")).toEqual([]);
  expect(listItems("a\rb\n c")).toEqual(["a\rb", "c"]);
});

test("secret-looking fields match Rust", () => {
  for (const f of ["password", "clientSecret", "access_token", "primaryKey", "keys", "props.api-keys", "connectionString", "Credential", "a.passwd"]) {
    expect(isSecretField(f), f).toBe(true);
  }
  for (const f of ["EnvironmentId", "displayName", "keyVaultId", "key.name", "monkeyed"]) expect(isSecretField(f), f).toBe(false);
  const rust = readFileSync(resolve(__dirname, "../../../src-tauri/src/redact.rs"), "utf8");
  const body = /pub const SECRET_FIELD_WORDS: &\[&str\] = &\[([^\]]*)\];/.exec(rust)?.[1] ?? "";
  expect([...body.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual([...SECRET_FIELD_WORDS]);
});

const rb = (over: Partial<RunbookFile> = {}): RunbookFile => ({ name: "R", variables: {}, steps: [], ...over });

test("names suggested from fields", () => {
  expect(suggestKeepName("EnvironmentId", rb())).toBe("environment_id");
  expect(suggestKeepName("userPrincipalName", rb())).toBe("user_principal_name");
  expect(suggestKeepName("properties.id", rb())).toBe("properties_id");
  expect(suggestKeepName("@odata-type", rb())).toBe("v__odata_type");
  expect(suggestKeepName("Path", rb())).toBe("path_2");
  expect(suggestKeepName("EnvironmentId", rb({ variables: { environment_id: {} } }))).toBe("environment_id_2");
});

test("masked columns", () => {
  expect(maskedColumns(["password"], ["appId", "password"])).toEqual(["password"]);
  expect(maskedColumns(["properties.secret.value"], ["properties.secret", "x"])).toEqual(["properties.secret"]);
  expect(maskedColumns(["properties"], ["properties.a", "properties.b"])).toEqual(["properties.a", "properties.b"]);
  expect(maskedColumns(["pass"], ["password"])).toEqual([]);
  expect(maskedColumns([], ["a"])).toEqual([]);
});

test("which step keeps a variable, and its secret fields", () => {
  const file = rb({
    variables: { pw: { secret: true }, id: {} },
    steps: [
      { title: "a", argv: ["az"], keep: { id: "appId", pw: "password" } },
      { title: "b", argv: ["az"] },
    ],
  });
  expect(keptBy(file, "pw")).toBe(0);
  expect(keptBy(file, "nope")).toBeNull();
  expect(keptBy(file, "constructor")).toBeNull();
  expect(secretKeptFields(file, 0)).toEqual(["password"]);
  expect(secretKeptFields(file, 1)).toEqual([]);
});
