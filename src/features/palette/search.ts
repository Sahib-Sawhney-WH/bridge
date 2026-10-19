import fuzzysort from "fuzzysort";
import type { HistoryEntry, IndexEntry } from "../../lib/schema";

// Plain-English verbs people type, mapped to the verbs the CLIs use.
const SYNONYMS: Record<string, string> = {
  remove: "delete", erase: "delete", destroy: "delete",
  make: "create", new: "create",
  save: "set", store: "set",
  view: "show", see: "show", get: "show", display: "show",
  find: "list", all: "list",
  change: "update", edit: "update", modify: "update",
  signin: "login", logon: "login",
  environment: "env", environments: "env",
};

export function expandQuery(query: string): string[] {
  const words = query.trim().split(/\s+/);
  const swapped = words.map((w) => SYNONYMS[w.toLowerCase()] ?? w);
  const variant = swapped.join(" ");
  return variant.toLowerCase() === words.join(" ").toLowerCase() ? [query.trim()] : [query.trim(), variant];
}

export type Target = { entry: IndexEntry; summary: Fuzzysort.Prepared; id: Fuzzysort.Prepared };

export function prepareTargets(entries: IndexEntry[]): Target[] {
  return entries.map((entry) => ({
    entry,
    summary: fuzzysort.prepare(entry.summary),
    id: fuzzysort.prepare(entry.id),
  }));
}

export function search(targets: Target[], query: string, limit = 40): IndexEntry[] {
  if (!query.trim()) return [];
  const best = new Map<string, { entry: IndexEntry; score: number }>();
  for (const [i, q] of expandQuery(query).entries()) {
    // Score each word on its own so "save secret" matches "Save a secret to a key vault".
    const words = q.split(/\s+/);
    const results = fuzzysort.go(words[0]!, targets, { keys: ["summary", "id"], limit: 400 });
    for (const r of results) {
      let score = r.score;
      for (const w of words.slice(1)) {
        const s = Math.max(
          fuzzysort.single(w, r.obj.summary)?.score ?? 0,
          fuzzysort.single(w, r.obj.id)?.score ?? 0,
        );
        if (s === 0) {
          score = 0;
          break;
        }
        score *= s;
      }
      if (score === 0) continue;
      score *= i === 0 ? 1 : 0.95; // the user's own words beat a synonym
      const prev = best.get(r.obj.entry.id);
      if (!prev || score > prev.score) best.set(r.obj.entry.id, { entry: r.obj.entry, score });
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit).map((x) => x.entry);
}

export function recentCommands(history: HistoryEntry[], index: IndexEntry[], limit: number): IndexEntry[] {
  const byId = new Map(index.map((e) => [e.id, e]));
  const seen = new Set<string>();
  const out: IndexEntry[] = [];
  for (const h of history) {
    if (!h.commandId || seen.has(h.commandId)) continue;
    seen.add(h.commandId);
    const entry = byId.get(h.commandId);
    if (entry) out.push(entry);
    if (out.length === limit) break;
  }
  return out;
}

/** Stable-group by CLI: groups ordered by their best-ranked result, rank order kept inside each group. */
export function groupByCli(entries: IndexEntry[]): IndexEntry[] {
  const groups = new Map<string, IndexEntry[]>();
  for (const e of entries) groups.set(e.cli, [...(groups.get(e.cli) ?? []), e]);
  return [...groups.values()].flat();
}
