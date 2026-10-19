import { create } from "zustand";
import type { ResultTable } from "./table";

export type OutputTab = "terminal" | "table";

type ResultsState = {
  /** The latest run's parsed output. Memory only: never persisted, never sent to history, never logged. */
  result: ResultTable | null;
  tab: OutputTab;
  setTab: (tab: OutputTab) => void;
  /** `select` opens the Table tab: the run asked for `-o json` or pac `--json`. */
  show: (result: ResultTable, select: boolean) => void;
  clear: () => void;
};

export const useResults = create<ResultsState>()((set) => ({
  result: null,
  tab: "terminal",
  setTab: (tab) => set((s) => ({ tab: tab === "table" && !s.result ? "terminal" : tab })),
  show: (result, select) => set((s) => ({ result, tab: select ? "table" : s.tab })),
  clear: () => set({ result: null, tab: "terminal" }),
}));
