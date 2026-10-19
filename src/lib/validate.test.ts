import fixture from "../../tests/fixtures/catalog/keyvault-secret-set.json";
import type { CommandSchema } from "./schema";
import { firstError, validate } from "./validate";

const schema = fixture as CommandSchema;
const typed: CommandSchema = {
  ...schema,
  params: [
    { name: "--count", aliases: [], type: "int", required: false, help: "" },
    { name: "--body", aliases: [], type: "json", required: false, help: "" },
    { name: "--sku", aliases: [], type: "enum", required: false, choices: ["Basic", "Standard"], help: "" },
  ],
};

test("required fields", () => {
  const errors = validate(schema, { "--name": "x" });
  expect(errors).toEqual({ "--vault-name": "Enter a value for Vault name." });
  expect(firstError(schema, errors)).toBe("Vault name: Enter a value for Vault name.");
  expect(validate(schema, { "--name": "x", "--vault-name": "kv" })).toEqual({});
});

test("typed fields", () => {
  expect(validate(typed, { "--count": "3", "--body": "{\"a\":1}", "--sku": "Basic" })).toEqual({});
  expect(validate(typed, { "--count": "3.5" })["--count"]).toBe("Enter a whole number.");
  expect(validate(typed, { "--body": "{a" })["--body"]).toBe("Enter valid JSON.");
  expect(validate(typed, { "--sku": "Gold" })["--sku"]).toBe("Pick one of: Basic, Standard.");
  expect(firstError(typed, {})).toBeNull();
});

test("enum values match choices case-insensitively", () => {
  expect(validate(typed, { "--sku": "basic" })).toEqual({});
  expect(validate(typed, { "--sku": "STANDARD" })).toEqual({});
});
