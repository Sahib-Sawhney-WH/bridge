import fixture from "../../tests/fixtures/catalog/keyvault-secret-set.json";
import type { CommandSchema } from "./schema";

test("fixture satisfies CommandSchema", () => {
  const schema: CommandSchema = fixture as CommandSchema;
  expect(schema.params.find((p) => p.name === "--value")?.secret).toBe(true);
});
