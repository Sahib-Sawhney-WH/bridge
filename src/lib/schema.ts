// Mirror of src-tauri/src/catalog/schema.rs. Change both, plus tests/fixtures/catalog, together.
export type Cli = "az" | "pac";
export type Risk = "low" | "medium" | "high";
export type CommandStatus = "ga" | "preview" | "experimental" | "deprecated";
export type ParamType = "string" | "int" | "bool" | "enum" | "json" | "file" | "list";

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
};

export type AzState =
  | { state: "missing" }
  | { state: "signedOut" }
  | { state: "signedIn"; tenantId: string; tenantName: string | null; subscriptionId: string; subscriptionName: string; user: string };
export type PacState =
  | { state: "missing" }
  | { state: "signedOut" }
  | { state: "signedIn"; profileName: string | null; user: string; environmentName: string | null; environmentUrl: string | null };
export type AppContext = { az: AzState; pac: PacState };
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
export type Gate = { kind: "none" } | { kind: "repeat" } | { kind: "typeName"; expected: string; hint: string };
export type EnvironmentType = "production" | "sandbox" | "developer" | "trial" | "default";
// Mirror of src-tauri/src/resolvers (ResolverOption, ResolveResult).
export type ResolverOption = { value: string; label?: string };
/** `error` is plain, redacted text shown after "Couldn't load: ". */
export type ResolveResult = { options: ResolverOption[]; error?: string };
