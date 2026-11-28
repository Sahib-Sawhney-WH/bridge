import type { RunbookSummary } from "../../lib/schema";
import { searchRunbooks } from "./search";

const list: RunbookSummary[] = [
  { slug: "secrets", name: "Secrets", description: "Rotate keys", stepCount: 2, hasHighRisk: false },
  { slug: "envs", name: "Environments", stepCount: 1, hasHighRisk: true },
];

test("an empty query keeps the list order", () => {
  expect(searchRunbooks(list, "  ")).toEqual(list);
});

test("matches the name and the description", () => {
  expect(searchRunbooks(list, "environ").map((r) => r.slug)).toEqual(["envs"]);
  expect(searchRunbooks(list, "rotate").map((r) => r.slug)).toEqual(["secrets"]);
  expect(searchRunbooks(list, "zzzz")).toEqual([]);
});
