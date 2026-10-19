# CLAUDE.md

## What we're building

A desktop app (working name: **Bridge**) that wraps the Azure CLI (`az`) and the Power Platform CLI (`pac`) for IT administrators and developers. Users find a command by searching for what they want to do. The app explains the command in plain English and builds a form for its parameters, with live dropdowns filled from their real tenant. It shows the exact command before running it, then runs it in an embedded terminal.

The bet: Microsoft is moving Power Platform administration API-first. New features ship in the Power Platform API first, then reach SDKs, PAC CLI, PowerShell and connectors. Since September 2026, PAC CLI has auto-generated command groups for the Power Platform API (public preview: 15 namespaces, 200+ commands). Admins will increasingly have to use the CLI for things the admin center doesn't expose yet. Bridge makes that CLI approachable without hiding it.

### Who it's for
- **Primary:** IT admins and Power Platform admins who know the portals but not the CLIs.
- **Secondary:** Developers and DevOps engineers who want speed, history and reusable runbooks.
- **Buyer:** MSPs and consultancies managing many client tenants, and enterprise platform teams.

### Product principles (non-negotiable)
1. **Never hide the command.** Every form shows the exact command it will run, updated live. Users learn the CLI by using Bridge.
2. **Never touch credentials.** Sign-in is delegated to `az login` and `pac auth create`. Bridge never sees, stores or logs passwords, secrets or tokens.
3. **Never auto-execute.** AI and runbooks fill forms. A human presses Run, and high-risk commands need an extra confirmation.
4. **Generated, not hand-written.** The command catalog is generated from the installed CLIs, because both tools ship updates every few weeks. Hand-written content is only an overlay.
5. **Works offline and air-gapped.** No Bridge cloud service is required for core features.
6. **Raw terminal is always one click away.** Power users must never feel trapped.

---

## Architecture

```
UI (React + TS)        Command palette | Smart form | Terminal pane (xterm.js)
        │  Tauri IPC (typed commands + events)
Local core (Rust)      Catalog | Runner | Contexts | Guardrails | History | Runbooks
        │  child processes / PTY
External               az CLI | pac CLI | Entra ID (via the CLIs) | Power Platform API spec
```

### Stack
- **Shell:** Tauri 2. It's small, signs cleanly and deploys through Intune and MSI. Use Electron only if a hard blocker appears.
- **Backend:** Rust (`tokio`, `portable-pty`, `serde`, `serde_json`, `sqlx` + SQLite).
- **Frontend:** React 18, TypeScript (strict), Vite, Tailwind, Radix UI primitives, TanStack Query, Zustand, xterm.js (+ fit and web-links addons).
- **Forms:** Rendered from our own `CommandSchema` (below), not a generic JSON-schema form library.
- **Tests:** `cargo test`, Vitest + Testing Library, Playwright for end-to-end (via `tauri-driver`).
- **Package manager:** pnpm.

### Core modules (Rust, `src-tauri/src/`)

**`catalog/`**: Builds and serves the unified command catalog.
- `az` adapter: Azure CLI is built on Knack/argparse. Run a Python script with az's own bundled interpreter that loads the full command table (core + installed extensions) and dumps it to JSON. That gives groups, commands, arguments, types, required flags, defaults, choices, help and examples. Fallback: parse `az <cmd> --help`.
- `pac` adapter: Parse `pac help` and `pac <noun> help` recursively. For the generated Power Platform API groups, also ingest the Power Platform API OpenAPI spec for rich types and enums. Prefer spec data whenever it's available.
- Normalize everything to `CommandSchema`. Cache it per CLI version in `~/.bridge/catalog/<cli>-<version>.json`. Rebuild in the background when the version changes (`az version -o json`, `pac` banner).
- Overlay: `catalog/overlays/*.yaml` holds curated plain-English summaries, risk levels, resolver hints and "common recipes". Overlays merge onto generated data and must never be required for a command to work.

**`runner/`**: Executes commands.
- Run through a PTY so interactive prompts, colors and device-code login work.
- Build argv as an array and never shell-concatenate user input. Quote correctly per shell only when exporting a script.
- When a command supports `-o json` and the user hasn't chosen an output format, capture JSON and render it as a sortable table, while still showing raw output in the terminal.
- Stream stdout and stderr to the UI as events. Support cancel (SIGINT, then kill).

**`contexts/`**: Sign-in and "where am I pointed".
- A **Context** = Azure tenant + subscription + PAC auth profile + Power Platform environment.
- Isolate each Context's az state with `AZURE_CONFIG_DIR` (one dir per context under `~/.bridge/contexts/<id>/az`). This is the key feature for MSPs juggling client tenants.
- `az login` (offer `--use-device-code` and `--tenant`), `az account list/show/set`.
- `pac auth create`, `pac auth list`, `pac auth select`. Pass `--environment` explicitly per command, rather than relying on global PAC state, when the context specifies one.
- A persistent context bar shows tenant, subscription and environment, with a red "PROD" badge when the context is tagged production.

**`guardrails/`**: Risk classification and confirmation.
- Base risk from verb heuristics: `delete|purge|remove|reset|restore|revoke|disable` = high, `create|update|set|assign|add` = medium, `list|show|get` = low. Overlays override.
- High risk + production context means the user must type the resource name to confirm.
- Show a preview where the CLI has one (for example `az deployment group what-if`), and offer it before the real run.
- Parameters marked secret (`--password`, `--client-secret`, `--secret`, `*-key`, etc.) are masked in the UI and redacted in history and logs.

**`resolvers/`**: Live dropdowns for parameters.
- Map parameter names to list commands, run in the active context, cached with a short TTL:
  - `--subscription` → `az account list`
  - `--resource-group` / `-g` → `az group list --query "[].name"`
  - `--location` / `-l` → `az account list-locations`
  - `--vault-name`, `--name` (by command group) → the matching `az <group> list`
  - `--environment` / `-env` → `pac env list` (or `pac admin list` for admin commands)
- Resolvers are declarative YAML in `resolvers/*.yaml` so new ones don't need code changes.
- Always allow free-text entry as well. Never block on a resolver failing.

**`history/`**: SQLite log of what ran: when, which context, redacted command, exit code and duration. Searchable, with re-run into the form.

**`runbooks/`**: Multi-step, parameterized recipes in YAML (variables, steps, per-step risk, optional "stop on failure").
- Run step by step with review, or end to end with one confirmation (never for high-risk steps).
- Export to PowerShell, bash, GitHub Actions or Azure DevOps YAML.
- Import and export as files so teams can share through git. Cloud sync is a later paid feature.

### `CommandSchema` (the contract between catalog, form and runner)
```ts
type CommandSchema = {
  id: string;                 // "az keyvault secret set"
  cli: "az" | "pac";
  path: string[];             // ["keyvault", "secret", "set"]
  summary: string;            // one line, plain English
  description?: string;       // longer help
  examples: { title: string; command: string }[];
  risk: "low" | "medium" | "high";
  status?: "ga" | "preview" | "experimental" | "deprecated";
  supportsJsonOutput: boolean;
  params: ParamSchema[];
  source: { generatedFrom: "knack" | "help" | "openapi"; cliVersion: string; overlay?: string };
};

type ParamSchema = {
  name: string;               // "--vault-name"
  aliases: string[];          // ["-v"]
  type: "string" | "int" | "bool" | "enum" | "json" | "file" | "list";
  required: boolean;
  default?: unknown;
  choices?: string[];
  help: string;
  secret?: boolean;
  resolver?: string;          // resolver id
  group?: string;             // UI grouping, e.g. "Networking"
};
```
Any change to this type must update the TS type, the Rust struct and the fixtures in `tests/fixtures/catalog/` in the same PR.

### Optional AI assist (later milestone, off by default)
- "Describe what you want" → candidate commands → the user picks one → **the form is pre-filled, never run**.
- Grounded only in our local catalog, so it can't invent flags. Validate every suggested flag against `CommandSchema` and drop unknown ones.
- Pluggable provider, including a customer's own Azure OpenAI endpoint for enterprises. No catalog or command data leaves the machine unless the user enables it.
- `pac tool init-skills` emits PAC CLI skill files for coding agents. Evaluate them as grounding material.

---

## Repo layout
```
/src                    React app
  /features/palette     Command search (fuzzy + intent synonyms)
  /features/form        Schema-driven form, live command preview
  /features/terminal    xterm.js wrapper
  /features/contexts    Context bar, sign-in flows
  /features/runbooks
  /lib/ipc.ts           Typed wrappers around Tauri invoke/listen
/src-tauri/src          Rust core (modules above)
/src-tauri/scripts      az_dump_commands.py (runs inside az's Python)
/catalog/overlays       Curated YAML overlays
/resolvers              Resolver YAML
/tests/fixtures         Recorded catalog dumps + CLI outputs
/e2e                    Playwright specs
```

## Commands
```bash
pnpm install
pnpm tauri dev                  # run the app
pnpm test                       # Vitest
cargo test --manifest-path src-tauri/Cargo.toml
pnpm e2e                        # Playwright
pnpm catalog:build              # regenerate catalog from installed az/pac
pnpm lint && pnpm typecheck
```

## Conventions
- TypeScript strict. No `any` without a comment explaining why.
- Rust: `clippy -D warnings`, `thiserror` for errors, no `unwrap()` outside tests.
- All IPC goes through `src/lib/ipc.ts`. Components never call `invoke` directly.
- Never build a command string by concatenation. Pass argv arrays end to end.
- Never log raw commands. Always pass them through the redactor first.
- Tests that need real CLIs are tagged `#[ignore]` / `test.skip` unless `BRIDGE_LIVE=1`. CI uses recorded fixtures.
- UI copy is plain English, second person, no jargon in summaries. The flag name appears next to every friendly label.
- Accessibility: full keyboard flow (Ctrl+K palette → form → Ctrl+Enter run), visible focus, WCAG AA contrast, light and dark themes.

## Milestones
1. **MVP:** az + pac catalog generation, palette, schema form with live preview, embedded terminal, sign-in and a single context, history.
2. **v1 (sellable):** Multi-context with `AZURE_CONFIG_DIR` isolation, resolvers, guardrails + prod badge, JSON table view, runbooks with script export, signed MSI/MSIX, auto-update.
3. **v2:** AI assist, team runbook library and sync, admin policy file (org-wide blocked or approval-required commands), audit export, macOS build.

## Things to verify before building on them
- How the az command table loads extensions and lazy modules in the current az version. Test with several extensions installed.
- Where to fetch the current Power Platform API OpenAPI spec, and how PAC CLI's generated command names map to its operations.
- Whether PAC CLI exposes any machine-readable help output. If it does, prefer it over text parsing.
- Install paths across platforms: the az MSI install vs pip install, PAC as a .NET global tool (`dotnet tool install --global Microsoft.PowerApps.CLI.Tool`) vs the VS Code extension's bundled copy.

## Out of scope (for now)
- Replacing the portals or admin center UI.
- Our own auth flows or token storage.
- AWS or GCP CLIs. Design the catalog adapter interface so they could be added, but don't build them.
