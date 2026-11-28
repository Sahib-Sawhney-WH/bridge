// Mirror of src-tauri/src/catalog/schema.rs. Change both, plus tests/fixtures/catalog, together.
export type Cli = "az" | "pac" | "azd" | "func" | "kubectl";
export type Risk = "low" | "medium" | "high";
export type CommandStatus = "ga" | "preview" | "experimental" | "deprecated";
export type ParamType = "string" | "int" | "bool" | "enum" | "json" | "file" | "list";

export type ResultField = { name: string; label: string };

export type CommandSchema = {
  id: string;
  cli: Cli;
  path: string[];
  summary: string;
  description?: string;
  examples: { title: string; command: string }[];
  risk: Risk;
  status?: CommandStatus;
  supportsJsonOutput: boolean;
  params: ParamSchema[];
  /** Curated JSON result fields (overlays only). Absent when none. */
  resultFields?: ResultField[];
  source: { generatedFrom: "knack" | "help" | "openapi"; cliVersion: string; overlay?: string };
};

export type ParamSchema = {
  name: string;
  aliases: string[];
  type: ParamType;
  required: boolean;
  default?: unknown;
  choices?: string[];
  help: string;
  secret?: boolean;
  resolver?: string;
  group?: string;
};

export type IndexEntry = { id: string; cli: Cli; summary: string; status?: CommandStatus; risk: Risk };

export type CatalogState = "ready" | "building" | "missing" | "error";
export type CatalogStatus = {
  cli: Cli;
  state: CatalogState;
  version: string | null;
  commands: number;
  generatedAt: number | null;
  skipped: string[];
  message: string | null;
};

export type HistoryEntry = {
  id: number;
  ts: number;
  cli: Cli;
  commandId: string | null;
  argv: string[];
  context: Record<string, unknown>;
  exitCode: number | null;
  durationMs: number;
  confirmation?: string;
  policyBlocked?: boolean;
};

export type AuditOutcome = "all" | "success" | "failed" | "blocked";
export type AuditFormat = "csv" | "json" | "jsonl";
export type HistoryFilter = {
  query?: string;
  cli?: Cli;
  contextName?: string;
  fromTs?: number;
  toTs?: number;
  outcome?: AuditOutcome;
  productionOnly?: boolean;
  limit?: number;
};
export type AuditQueryResult = { total: number; entries: HistoryEntry[]; contexts: string[] };
export type AuditExportResult = { path: string; count: number; total?: number; truncated?: boolean };

export type AzState =
  | { state: "missing" }
  | { state: "signedOut" }
  | { state: "signedIn"; tenantId: string; tenantName: string | null; subscriptionId: string; subscriptionName: string; user: string };
export type PacState =
  | { state: "missing" }
  | { state: "signedOut" }
  | { state: "signedIn"; profileName: string | null; user: string; environmentName: string | null; environmentUrl: string | null };
export type KubeState =
  | { state: "missing" }
  | { state: "noContext" }
  | { state: "active"; context: string; cluster: string | null; namespace: string | null };
export type KubeContext = { name: string; cluster: string | null; namespace: string | null; current: boolean };
export type AppContext = { az: AzState; pac: PacState; kube: KubeState; policyProduction?: boolean };
export type Subscription = { id: string; name: string; tenantId: string; isDefault: boolean };
export type PacProfile = {
  index: number; active: boolean; name: string | null; user: string; cloud: string | null;
  environmentName: string | null; environmentUrl: string | null;
};

// Mirror of src-tauri/src/contexts/store.rs and guardrails.rs.
export type Context = {
  id: string; name: string; production: boolean; azConfigDir: string | null;
  pacProfile: string | null; pacEnvironment: string | null; createdAt: number;
};
export type ContextPatch = { name?: string; production?: boolean; pacProfile?: string; pacEnvironment?: string };
/** `pacProfileMissing` names the context's pac profile when Bridge couldn't select it on the switch. */
export type SwitchResult = { context: Context; pacProfileMissing: string | null };
export type Gate =
  | { kind: "none" }
  | { kind: "repeat" }
  | { kind: "typeName"; expected: string; hint: string; policyTriggered?: boolean; policyReason?: string }
  | { kind: "blocked"; reason: string };
export type EnvironmentType = "production" | "sandbox" | "developer" | "trial" | "default";
// Mirror of src-tauri/src/resolvers (ResolverOption, ResolveResult).
export type ResolverOption = { value: string; label?: string };
/** `error` is plain, redacted text shown after "Couldn't load: ". */
export type ResolveResult = { options: ResolverOption[]; error?: string };

// Mirror of src-tauri/src/runbooks (mod.rs, inspect.rs, store.rs, export.rs) and ipc.rs (RunbookTag).
// Optional fields are absent from the JSON when unset; Rust skips `None`.
/** `list` is present only when true: the value is a list of items (one per line in the app). */
export type RunbookVariable = { label?: string; default?: string; secret?: boolean; resolver?: string; list?: boolean };
/** `stopOnFailure` is present only when it is `false`. Absent means `true`. */
/**
 * `keep` maps a variable to the field of this step's JSON result it takes (absent when empty).
 * `forEach` names the list variable this step runs once for each item of.
 */
export type RunbookStep = {
  title: string;
  argv: string[];
  stopOnFailure?: boolean;
  keep?: Record<string, string>;
  forEach?: string;
};
export type RunbookFile = {
  name: string;
  description?: string;
  variables: Record<string, RunbookVariable>;
  steps: RunbookStep[];
};
/** `commandId` is absent when no catalog command matches the step. Risk and policy blocks are computed on every load. */
export type StepInfo = { commandId?: string; risk: Risk; blockedReason?: string };
export type LibrarySource = "user" | "policy";
export type LibraryInfo = {
  id: string;
  name: string;
  path: string;
  readOnly: boolean;
  source: LibrarySource;
  isGitRepo: boolean;
  gitBranch?: string;
  missing: boolean;
};
/** `text` is the file's exact content. `modified` is its mtime in ms. */
export type LoadedRunbook = {
  slug: string;
  text: string;
  runbook: RunbookFile;
  steps: StepInfo[];
  warnings: string[];
  modified: number;
  libraryId?: string;
  libraryName?: string;
  readOnly?: boolean;
};
export type ExportPreview = { text: string; warnings: string[] };
export type RunbookSummary = {
  slug: string;
  name: string;
  description?: string;
  stepCount: number;
  hasHighRisk: boolean;
  hasBlocked?: boolean;
  libraryId?: string;
  libraryName?: string;
  readOnly?: boolean;
};
/** `skipped` holds "file: reason" for each file that couldn't be read as a runbook. */
export type RunbookList = { runbooks: RunbookSummary[]; skipped: string[]; libraries?: LibraryInfo[] };
export type ExportTarget = "powerShell" | "bash" | "gitHubActions" | "azureDevOps";
/** Which runbook step a run came from. `step` is 1-based; the name is capped at 200 characters. */
export type RunbookTag = { name: string; step: number; item?: number };

export type Theme = "system" | "light" | "dark";
export type ShellChoice = { id: string; label: string };
export type AiProvider = "azureOpenAi" | "local" | "openaiCompatible";
export type AzureAuthMode = "entraId" | "apiKey";
export type AiKeySource = "env" | "keychain" | "none";
export type AiSettings = {
  enabled: boolean;
  provider: AiProvider;
  endpoint?: string | null;
  model?: string | null;
  deployment?: string | null;
  apiVersion?: string | null;
  azureAuth: AzureAuthMode;
};
export type AiSettingsPatch = {
  enabled?: boolean;
  provider?: AiProvider;
  endpoint?: string;
  model?: string;
  deployment?: string;
  apiVersion?: string;
  azureAuth?: AzureAuthMode;
};
export type AiKeyStatus = { hasApiKey: boolean; source: AiKeySource };
export type AiSuggestion = {
  commandId: string;
  summary: string;
  risk: Risk;
  explanation: string;
  values: Record<string, string | boolean>;
  droppedFlags: number;
  blockedReason?: string;
};
export type AiSuggestResult = { suggestions: AiSuggestion[]; note?: string };
export type AiTestResult = { ok: boolean; message: string };
export type PolicySummary = {
  active: boolean;
  corrupt: boolean;
  blockedCount: number;
  confirmCount: number;
  productionRuleCount: number;
  aiLockedOff: boolean;
  allowedAiEndpointsCount: number;
  runbookLibraryCount: number;
};
export type Settings = {
  theme: Theme;
  updateUrl: string | null;
  updateUrlLocked: boolean;
  canUpdate: boolean;
  defaultShell: string | null;
  availableShells: ShellChoice[];
  activeShellLabel: string;
  policy?: PolicySummary;
  ai?: AiSettings;
  aiLockedOff?: boolean;
  aiAllowedEndpoints?: string[];
  aiHasApiKey?: boolean;
  aiKeySource?: AiKeySource;
};
export type SettingsPatch = { theme?: Theme; updateUrl?: string; defaultShell?: string; ai?: AiSettingsPatch };
export type UpdateInfo = { version: string; notes: string | null };
