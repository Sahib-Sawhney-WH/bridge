# Bridge

Find an `az` or `pac` command by describing what you want to do, fill in a form that shows the exact command as you type, and run it in the built-in terminal.

## Requirements (Windows 11)

- Azure CLI: `winget install Microsoft.AzureCLI`
- Power Platform CLI: `winget install Microsoft.PowerAppsCLI`
- For development: Rust (rustup), Visual Studio Build Tools with C++, Node 20 or later, pnpm

## Develop

```powershell
pnpm install
pnpm tauri dev                                    # run the app
pnpm test                                         # UI tests (Vitest)
cargo test --manifest-path src-tauri/Cargo.toml   # Rust tests
pnpm e2e                                          # builds the debug app, then runs Playwright against it
pnpm catalog:build                                # refresh the bundled command snapshot from your installed CLIs
pnpm lint; pnpm typecheck
```

`pnpm e2e` needs `cargo` on your PATH. Its screenshots of every UI state land in `test-results/screens/`.

## Contexts and guardrails

- Each context has its own Azure sign-in folder (`AZURE_CONFIG_DIR`), so you can stay signed in to several tenants at once. The Default context uses your normal `~/.azure`.
- pac profiles are machine-wide, so a context only remembers which profile and environment to select.
- High-risk commands ask you to press Run twice. In a production context they ask you to type the resource name instead.
- Limit: commands you type yourself in the PowerShell pane are not checked. That pane is the raw terminal.

## Principles

- Never hide the command. Every form shows the exact command it will run.
- Never touch credentials. Sign-in runs through `az login` and `pac auth create` in the terminal, so Bridge never sees your passwords or tokens.
- Never run anything on its own. You press Run.
- The command catalog is generated from the CLIs you have installed, not written by hand.
- Works offline. No Bridge cloud service is needed.
- The raw terminal is always one click away.
