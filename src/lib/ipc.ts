import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  AppContext, CatalogStatus, CommandSchema, Context, ContextPatch, EnvironmentType, Gate, HistoryEntry, IndexEntry,
  PacProfile, ResolveResult, Subscription, SwitchResult,
} from "./schema";

export type Unlisten = () => void;

export const ipc = {
  searchIndex: () => invoke<IndexEntry[]>("search_index"),
  getCommand: (id: string) => invoke<CommandSchema>("get_command", { id }),
  catalogStatus: () => invoke<CatalogStatus[]>("catalog_status"),

  runCommand: (runId: string, commandId: string | null, argv: string[], cols: number, rows: number, confirmation: string | null = null) =>
    invoke<void>("run_command", { runId, commandId, argv, cols, rows, confirmation }),
  runGate: (commandId: string | null, argv: string[]) => invoke<Gate>("run_gate", { commandId, argv }),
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

  listContexts: () => invoke<Context[]>("list_contexts"),
  activeContext: () => invoke<Context>("active_context"),
  createContext: (name: string, production: boolean) => invoke<Context>("create_context", { name, production }),
  updateContext: (id: string, patch: ContextPatch) => invoke<Context>("update_context", { id, patch }),
  /** The switch result when the active context was deleted and Bridge fell back to Default. */
  deleteContext: (id: string) => invoke<SwitchResult | null>("delete_context", { id }),
  switchContext: (id: string) => invoke<SwitchResult>("switch_context", { id }),
  environmentType: (url: string) => invoke<EnvironmentType | null>("environment_type", { url }),
  /** Options for a resolver-backed field. `fresh` skips the 5-minute cache (refresh and retry). */
  resolve: (resolverId: string, commandId: string | null, fresh = false) =>
    invoke<ResolveResult>("resolve", { resolverId, commandId, fresh }),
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
  onContextSwitched: (cb: (c: Context) => void): Promise<Unlisten> => listen<Context>("context://switched", (e) => cb(e.payload)),
};
