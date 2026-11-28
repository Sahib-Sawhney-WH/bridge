import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  AiKeyStatus, AiSettings, AiSuggestResult, AiTestResult, AppContext, AuditExportResult, AuditFormat, AuditQueryResult, CatalogStatus, CommandSchema, Context, ContextPatch, EnvironmentType, ExportPreview, ExportTarget, Gate,
  HistoryEntry, HistoryFilter, IndexEntry, KubeContext, LibraryInfo, LoadedRunbook, PacProfile, PolicySummary, ResolveResult, RunbookList, RunbookTag, Settings, SettingsPatch, Subscription, SwitchResult, UpdateInfo,
} from "./schema";

export type Unlisten = () => void;

export const ipc = {
  searchIndex: () => invoke<IndexEntry[]>("search_index"),
  getCommand: (id: string) => invoke<CommandSchema>("get_command", { id }),
  catalogStatus: () => invoke<CatalogStatus[]>("catalog_status"),

  runCommand: (runId: string, commandId: string | null, argv: string[], cols: number, rows: number, confirmation: string | null = null, runbook: RunbookTag | null = null) =>
    invoke<void>("run_command", { runId, commandId, argv, cols, rows, confirmation, runbook }),
  runGate: (commandId: string | null, argv: string[]) => invoke<Gate>("run_gate", { commandId, argv }),
  runWrite: (runId: string, data: string) => invoke<void>("run_write", { runId, data }),
  runResize: (runId: string, cols: number, rows: number) => invoke<void>("run_resize", { runId, cols, rows }),
  cancelRun: (runId: string) => invoke<void>("cancel_run", { runId }),

  shellStart: (cols: number, rows: number) => invoke<void>("shell_start", { cols, rows }),
  shellWrite: (data: string) => invoke<void>("shell_write", { data }),
  shellResize: (cols: number, rows: number) => invoke<void>("shell_resize", { cols, rows }),

  listHistory: (query: string | null, limit: number) => invoke<HistoryEntry[]>("list_history", { query, limit }),
  queryAudit: (filter: HistoryFilter) => invoke<AuditQueryResult>("query_audit", { filter }),
  exportAudit: (filter: HistoryFilter, format: AuditFormat) => invoke<AuditExportResult | null>("export_audit", { filter, format }),

  getContext: () => invoke<AppContext>("get_context"),
  listSubscriptions: () => invoke<Subscription[]>("list_subscriptions"),
  setSubscription: (id: string) => invoke<void>("set_subscription", { id }),
  listPacProfiles: () => invoke<PacProfile[]>("list_pac_profiles"),
  selectPacProfile: (index: number) => invoke<void>("select_pac_profile", { index }),
  selectEnvironment: (environment: string) => invoke<void>("select_environment", { environment }),
  listKubeContexts: () => invoke<KubeContext[]>("list_kube_contexts"),
  selectKubeContext: (name: string) => invoke<void>("select_kube_context", { name }),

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
  listRunbooks: () => invoke<RunbookList>("list_runbooks"),
  getRunbook: (slug: string, libraryId?: string) =>
    invoke<LoadedRunbook>("get_runbook", libraryId ? { slug, libraryId } : { slug }),
  createRunbook: (name: string) => invoke<LoadedRunbook>("create_runbook", { name }),
  /** Writes the whole edited YAML text. Refused when the file changed since `expectedModified` or the library is read-only. */
  saveRunbook: (slug: string, text: string, expectedModified: number, libraryId?: string) =>
    invoke<LoadedRunbook>("save_runbook", libraryId ? { slug, text, expectedModified, libraryId } : { slug, text, expectedModified }),
  exportRunbook: (slug: string, target: ExportTarget, libraryId?: string) =>
    invoke<ExportPreview>("export_runbook", libraryId ? { slug, target, libraryId } : { slug, target }),
  /** Opens a native save dialog. Resolves to the saved path, or null if the user cancelled. */
  saveExport: (slug: string, target: ExportTarget, libraryId?: string) =>
    invoke<string | null>("save_export", libraryId ? { slug, target, libraryId } : { slug, target }),
  /** Opens a native file picker. Resolves to the imported runbook, or null if the user cancelled. */
  importRunbook: () => invoke<LoadedRunbook | null>("import_runbook"),
  listRunbookLibraries: () => invoke<LibraryInfo[]>("list_runbook_libraries"),
  pickRunbookLibraryFolder: () => invoke<string | null>("pick_runbook_library_folder"),
  addRunbookLibrary: (name: string, path: string, readOnly: boolean) =>
    invoke<LibraryInfo>("add_runbook_library", { name, path, readOnly }),
  removeRunbookLibrary: (id: string) => invoke<void>("remove_runbook_library", { id }),
  copyRunbookToPersonal: (libraryId: string, slug: string) =>
    invoke<LoadedRunbook>("copy_runbook_to_personal", { libraryId, slug }),
  refreshRunbookLibrary: (id: string) => invoke<string>("refresh_runbook_library", { id }),

  getSettings: () => invoke<Settings>("get_settings"),
  setSettings: (patch: SettingsPatch) => invoke<Settings>("set_settings", { patch }),
  aiSuggest: (prompt: string) => invoke<AiSuggestResult>("ai_suggest", { prompt }),
  aiTestConnection: (candidate?: AiSettings) =>
    invoke<AiTestResult>("ai_test_connection", candidate ? { candidate } : {}),
  aiSetApiKey: (key: string) => invoke<AiKeyStatus>("ai_set_api_key", { key }),
  aiClearApiKey: () => invoke<AiKeyStatus>("ai_clear_api_key"),
  policyStatus: () => invoke<PolicySummary>("policy_status"),
  commandBlock: (commandId: string | null, argv: string[]) => invoke<string | null>("command_block", { commandId, argv }),

  /** The update the last check found, or null. Never makes a network call. */
  updateStatus: () => invoke<UpdateInfo | null>("update_status"),
  /** Checks the configured address now. Null when there's no update, no address, or the check failed. */
  checkForUpdates: () => invoke<UpdateInfo | null>("check_for_updates"),
  /** Downloads, verifies and installs the found update, then restarts. Refused while a run is active. */
  installUpdate: () => invoke<void>("install_update"),
};

export type RunOutput = { runId: string; data: string };
export type RunExit = { runId: string; code: number | null; durationMs: number };

export const events = {
  onRunOutput: (cb: (p: RunOutput) => void): Promise<Unlisten> => listen<RunOutput>("runner://output", (e) => cb(e.payload)),
  onRunExit: (cb: (p: RunExit) => void): Promise<Unlisten> => listen<RunExit>("runner://exit", (e) => cb(e.payload)),
  onShellOutput: (cb: (p: { data: string }) => void): Promise<Unlisten> =>
    listen<{ data: string }>("shell://output", (e) => cb(e.payload)),
  onShellExit: (cb: () => void): Promise<Unlisten> => listen("shell://exit", () => cb()),
  /** The backend is restarting the embedded shell because the Default shell setting changed. */
  onShellRestarting: (cb: (p: { label: string }) => void): Promise<Unlisten> =>
    listen<{ label: string }>("shell://restarting", (e) => cb(e.payload)),
  onCatalogUpdated: (cb: (s: CatalogStatus[]) => void): Promise<Unlisten> =>
    listen<CatalogStatus[]>("catalog://updated", (e) => cb(e.payload)),
  onContextSwitched: (cb: (c: Context) => void): Promise<Unlisten> => listen<Context>("context://switched", (e) => cb(e.payload)),
  onUpdateAvailable: (cb: (u: UpdateInfo) => void): Promise<Unlisten> => listen<UpdateInfo>("update://available", (e) => cb(e.payload)),
  /** The update shown earlier no longer applies (nothing found, updates turned off, or the address changed). */
  onUpdateCleared: (cb: () => void): Promise<Unlisten> => listen("update://cleared", () => cb()),
};
