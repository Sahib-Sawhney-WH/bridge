import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  AppContext, CatalogStatus, CommandSchema, HistoryEntry, IndexEntry, PacProfile, Subscription,
} from "./schema";

export type Unlisten = () => void;

export const ipc = {
  searchIndex: () => invoke<IndexEntry[]>("search_index"),
  getCommand: (id: string) => invoke<CommandSchema>("get_command", { id }),
  catalogStatus: () => invoke<CatalogStatus[]>("catalog_status"),

  runCommand: (runId: string, commandId: string | null, argv: string[], cols: number, rows: number) =>
    invoke<void>("run_command", { runId, commandId, argv, cols, rows }),
  runWrite: (runId: string, data: string) => invoke<void>("run_write", { runId, data }),
  runResize: (runId: string, cols: number, rows: number) => invoke<void>("run_resize", { runId, cols, rows }),
  cancelRun: (runId: string) => invoke<void>("cancel_run", { runId }),

  shellStart: (cols: number, rows: number) => invoke<void>("shell_start", { cols, rows }),
  shellWrite: (data: string) => invoke<void>("shell_write", { data }),
  shellResize: (cols: number, rows: number) => invoke<void>("shell_resize", { cols, rows }),

  listHistory: (query: string | null, limit: number) => invoke<HistoryEntry[]>("list_history", { query, limit }),

  getContext: () => invoke<AppContext>("get_context"),
  listSubscriptions: () => invoke<Subscription[]>("list_subscriptions"),
  setSubscription: (id: string) => invoke<void>("set_subscription", { id }),
  listPacProfiles: () => invoke<PacProfile[]>("list_pac_profiles"),
  selectPacProfile: (index: number) => invoke<void>("select_pac_profile", { index }),
  selectEnvironment: (environment: string) => invoke<void>("select_environment", { environment }),
};

export type RunOutput = { runId: string; data: string };
export type RunExit = { runId: string; code: number | null; durationMs: number };

export const events = {
  onRunOutput: (cb: (p: RunOutput) => void): Promise<Unlisten> => listen<RunOutput>("runner://output", (e) => cb(e.payload)),
  onRunExit: (cb: (p: RunExit) => void): Promise<Unlisten> => listen<RunExit>("runner://exit", (e) => cb(e.payload)),
  onShellOutput: (cb: (p: { data: string }) => void): Promise<Unlisten> =>
    listen<{ data: string }>("shell://output", (e) => cb(e.payload)),
  onShellExit: (cb: () => void): Promise<Unlisten> => listen("shell://exit", () => cb()),
  onCatalogUpdated: (cb: (s: CatalogStatus[]) => void): Promise<Unlisten> =>
    listen<CatalogStatus[]>("catalog://updated", (e) => cb(e.payload)),
};
