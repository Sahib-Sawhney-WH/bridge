import fuzzysort from "fuzzysort";
import type { RunbookSummary } from "../../lib/schema";

/** Fuzzy search over a runbook's name and description. An empty query keeps the list's order. */
export function searchRunbooks(list: RunbookSummary[], query: string): RunbookSummary[] {
  const q = query.trim();
  if (!q) return list;
  const targets = list.map((r) => ({ r, name: r.name, description: r.description ?? "" }));
  return fuzzysort.go(q, targets, { keys: ["name", "description"] }).map((x) => x.obj.r);
}
