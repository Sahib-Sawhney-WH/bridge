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
