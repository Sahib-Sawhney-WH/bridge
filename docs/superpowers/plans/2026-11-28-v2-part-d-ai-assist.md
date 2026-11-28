# Bridge v2 Part D — Optional AI Assist Implementation Plan

> Goal: Add opt-in, policy-controllable, strictly catalog-grounded AI command suggestions supporting Azure OpenAI / Microsoft Foundry (Entra ID), local loopback OpenAI-compatible servers (Ollama / Foundry Local), and HTTPS OpenAI-compatible endpoints (OS keyring / env var) — with zero network calls when off, zero secrets sent or pre-filled, and zero auto-execution.

**Spec:** `docs/superpowers/specs/2026-11-28-bridge-v2-design.md` (Part D)

---

## Architecture & Security Invariants

1. **Off by default:** `settings.ai.enabled` defaults to `false`. Zero network traffic until explicitly enabled by the user.
2. **Policy enforced in Rust:**
   - `AdminPolicy::ai_locked_off()` (`corrupt || allow_ai == Some(false)`) blocks `ai_suggest` and `ai_test_connection`, hides Ask AI in the Palette, and locks the Settings toggle off.
   - `AdminPolicy::check_ai_endpoint(url)` enforces `allowedAiEndpoints` by normalized origin (`scheme://host[:port]`, case-insensitive host, default ports omitted) whenever the allowlist is non-empty.
3. **Zero credentials in `settings.json` or frontend:**
   - `AiSettings` stores only non-secret configuration (`enabled`, `provider`, `endpoint`, `model`, `deployment`, `apiVersion`, `azureAuth`).
   - API keys live exclusively in the OS credential store (`keyring` crate) or `BRIDGE_AI_API_KEY` env var. Only `aiHasApiKey: bool` and `aiKeySource: "env" | "keychain" | "none"` are returned to the UI.
   - Azure OpenAI defaults to Entra ID via `az account get-access-token --resource https://cognitiveservices.azure.com -o json --only-show-errors` in the active context.
4. **Loopback-only HTTP:** `local` provider rejects any URL whose scheme isn't `http` or whose host isn't `localhost`, `127.0.0.1`, or `[::1]`. `azureOpenAi` and `openaiCompatible` require `https://`.
5. **Minimal context sent to model:** Only the user prompt and up to 20 locally scored catalog `CommandSchema` summaries + non-secret parameter metadata. Never sends secrets, command history, terminal output, env vars, or kubeconfig.
6. **Strict catalog grounding in Rust:**
   - Every suggested `commandId` must exist in `CatalogService`; unknown IDs are dropped.
   - Every suggested param key must match a `ParamSchema.name` or alias (normalized to canonical `name`); unknown flags are dropped and counted in `droppedFlags`.
   - Params with `secret == Some(true)` are always stripped (never pre-filled).
   - Values are type-checked (`bool`, `int`, case-insensitive `enum` normalized to choice casing, non-empty strings for `string`/`list`/`json`/`file`); invalid values are dropped.
   - Each suggestion carries `risk`, `summary`, and `blockedReason` (from `AdminPolicy::blocked_reason`).
7. **Never auto-executes:** Picking a suggestion opens `CommandForm` with validated values pre-filled so the user reviews the live preview and chooses whether to run.

---

## File Plan

### 1. Dependencies & Policy Helpers
- `src-tauri/Cargo.toml`: Add `reqwest = { version = "0.13", default-features = false, features = ["json", "rustls"] }` (already in `Cargo.lock`) and `keyring = { version = "3", features = ["windows-native", "apple-native", "sync-secret-service", "crypto-rust"] }`.
- `src-tauri/src/policy.rs`: Add `ai_locked_off(&self) -> bool` and `check_ai_endpoint(&self, url: &Url) -> AppResult<()>` (with normalized origin matching + unit tests).
- `src-tauri/src/catalog/service.rs`: Add `all_commands(&self) -> Vec<CommandSchema>` for local candidate scoring.

### 2. Settings & Credential Storage
- `src-tauri/src/settings.rs`:
  - Add `AiProvider` (`AzureOpenAi`, `Local`, `OpenAiCompatible`), `AzureAuthMode` (`EntraId`, `ApiKey`), `AiSettings` (`skip_serializing_if` when default so v1/existing `settings.json` stays clean), and `AiSettingsPatch`.
  - Validate provider/endpoint rules on save (`local` loopback `http://`, `azureOpenAi` and `openaiCompatible` `https://`; policy `allowAi: false` prevents enabling; policy `allowedAiEndpoints` validated on save and on request).
  - Unit tests verifying `settings.json` never contains any API key field and round-trips cleanly.

### 3. Rust AI Module (`src-tauri/src/ai.rs` + `src-tauri/src/lib.rs`)
- Endpoint URL normalization & chat-completions URL builder for all 3 providers.
- Keychain wrapper (`get_api_key`, `set_api_key`, `clear_api_key`, `key_source`) with `BRIDGE_AI_API_KEY` precedence and safe error handling if a headless OS has no keyring daemon.
- Entra ID bearer token acquisition via active `az` launcher (`az account get-access-token --resource https://cognitiveservices.azure.com -o json --only-show-errors`).
- Local catalog candidate selector (`select_candidates`, top 20 commands, omitting secret params from the prompt payload).
- OpenAI Chat Completions JSON request (30 s timeout, redacted error handling, tolerant JSON / fenced-JSON response parser).
- Strict `validate_suggestions` grounding engine (unknown command ID drop, alias normalization, unknown flag counting, secret param stripping, type/enum validation, policy block status).
- `suggest` and `test_connection` async entry points.
- Comprehensive Rust unit tests (including local `tokio::net::TcpListener` mock HTTP server tests for all 3 providers, policy lock/allowlist tests, loopback enforcement, secret/hallucination stripping, and zero real network calls).

### 4. Tauri IPCs (`src-tauri/src/ipc.rs`, `src-tauri/src/lib.rs`)
- Extend `SettingsView` with `ai`, `aiLockedOff`, `aiAllowedEndpoints`, `aiHasApiKey`, `aiKeySource`.
- Add and register:
  - `ai_suggest(prompt: String) -> AiSuggestResult`
  - `ai_test_connection() -> AiTestResult`
  - `ai_set_api_key(key: String) -> AiKeyStatus`
  - `ai_clear_api_key() -> AiKeyStatus`

### 5. Frontend Schema, IPC & Command Pre-fill
- `src/lib/schema.ts` & `src/lib/ipc.ts`: Mirror AI types (`AiProvider`, `AzureAuthMode`, `AiSettings`, `AiSuggestion`, `AiSuggestResult`, `AiTestResult`, `AiKeyStatus`), extend `Settings` and `SettingsPatch`, and add `aiSuggest`, `aiTestConnection`, `aiSetApiKey`, `aiClearApiKey`.
- `src/features/palette/openCommand.ts`: Support optional pre-filled `values?: FormValues` (merged over schema defaults/context) when opening a command from an AI suggestion.

### 6. UI (`SettingsDialog.tsx`, `Palette.tsx`, `noNetwork.test.ts`)
- `src/features/settings/SettingsDialog.tsx`: Add **AI assist** section:
  - Policy-locked banner when `aiLockedOff` is true; org endpoint allowlist hint when `aiAllowedEndpoints` is non-empty.
  - Enable checkbox (off by default), provider selector, endpoint / deployment / API version / model / Azure auth fields, write-only API key input with Save & Clear actions + key status, **Test connection** button, and explicit privacy notice.
- `src/features/palette/Palette.tsx`:
  - Read `SETTINGS_KEY` (already cached in `App.tsx`) to check `ai.enabled && !aiLockedOff`.
  - Show **Ask AI** button in Commands mode when enabled and query is non-empty (plus `Shift+Enter` shortcut).
  - Render loading state, inline error, or 1–3 catalog-grounded suggestion cards (command ID, `RiskTag` / `Policy blocked` badge, explanation, pre-filled flag chips, dropped-flag note).
  - Clicking a card calls `openCommand(queryClient, s.commandId, undefined, s.values)` and closes the palette — never auto-running.
- `src/lib/noNetwork.test.ts`: Whitelist any new `placeholder="..."` example URLs used in `SettingsDialog.tsx`.

### 7. Tests & Documentation
- Rust tests in `src-tauri/src/ai.rs`, `src-tauri/src/policy.rs`, `src-tauri/src/settings.rs`.
- Vitest tests in `src/features/settings/SettingsDialog.test.tsx` and `src/features/palette/Palette.test.tsx`.
- Playwright E2E test `e2e/ai.spec.ts` using a local `127.0.0.1` mock OpenAI-compatible HTTP server (zero external network) verifying end-to-end Ask AI -> strict filtering -> form pre-fill -> no auto-run.
- Update `README.md` with Optional AI Assist documentation.

---

## Verification Plan
- `pnpm lint` & `pnpm typecheck`
- `cargo test --manifest-path src-tauri/Cargo.toml --features dev-bins`
- `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` (default & `--features dev-bins`)
- `pnpm test` (Vitest, including `noNetwork.test.ts`)
- `pnpm e2e` (Playwright, all 16 specs including `e2e/ai.spec.ts`)
