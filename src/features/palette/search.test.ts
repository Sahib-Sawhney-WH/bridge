import type { HistoryEntry, IndexEntry } from "../../lib/schema";
import { expandQuery, groupByCli, prepareTargets, recentCommands, search } from "./search";

const entries: IndexEntry[] = [
  { id: "az keyvault secret set", cli: "az", summary: "Save a secret to a key vault, or add a new version if it exists.", risk: "medium" },
  { id: "az keyvault secret show", cli: "az", summary: "Get a specified secret from a given key vault.", risk: "low" },
  { id: "az group delete", cli: "az", summary: "Delete a resource group.", risk: "high" },
  { id: "az group list", cli: "az", summary: "List resource groups.", risk: "low" },
  { id: "pac env list", cli: "pac", summary: "List all Dataverse environments from Global Discovery Service (GDS).", risk: "low" },
];
const targets = prepareTargets(entries);

test("expandQuery adds synonym variants", () => {
  expect(expandQuery("remove group")).toEqual(["remove group", "delete group"]);
  expect(expandQuery("list groups")).toEqual(["list groups"]);
});

test("finds by summary words and by command path", () => {
  expect(search(targets, "save secret")[0]?.id).toBe("az keyvault secret set");
  expect(search(targets, "keyvault secret show")[0]?.id).toBe("az keyvault secret show");
  expect(search(targets, "environments").map((e) => e.id)).toContain("pac env list");
});

test("synonyms reach the right verb", () => {
  expect(search(targets, "remove resource group")[0]?.id).toBe("az group delete");
});

test("empty query returns nothing", () => {
  expect(search(targets, "   ")).toEqual([]);
});

test("recentCommands dedupes by command id, newest first", () => {
  const h = (id: number, commandId: string | null): HistoryEntry => ({
    id, ts: id, cli: "az", commandId, argv: [], context: {}, exitCode: 0, durationMs: 1,
  });
  const recent = recentCommands([h(3, "az group list"), h(2, "az group list"), h(1, "az group delete"), h(0, null)], entries, 5);
  expect(recent.map((e) => e.id)).toEqual(["az group list", "az group delete"]);
});

test("groupByCli keeps rank order inside each group and orders groups by best result", () => {
  const [kvSet, , groupDelete, groupList, envList] = entries as [IndexEntry, IndexEntry, IndexEntry, IndexEntry, IndexEntry];
  expect(groupByCli([envList, kvSet, groupDelete, groupList]).map((e) => e.id)).toEqual([
    "pac env list",
    "az keyvault secret set",
    "az group delete",
    "az group list",
  ]);
  expect(groupByCli([kvSet, envList, groupList]).map((e) => e.id)).toEqual([
    "az keyvault secret set",
    "az group list",
    "pac env list",
  ]);
});
