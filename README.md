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

## Live dropdowns

Some fields (resource group, location, subscription, key vault, Power Platform environment) offer a
list of real values from the active context.
- **When it loads:** only when you open the field or press its refresh button. Picking a command
  never runs anything.
- **What runs:** the list comes from a read-only command such as `az group list -o json`. Results are
  kept in memory for 5 minutes per context, and switching context clears them.
- **Free typing:** you can always type any value, including offline or when the list can't load.
- **Defining lists:** they live in `resolvers/*.yaml`. A resolver must be a low-risk (listing)
  command, or Bridge refuses it at load.
- **Privacy:** resolver output is never logged or written to history.

## Results table

- Commands that can print JSON show a **Show results as a table** switch (`-o json`). Turning it on adds `-o json` to the command, so you see it in the preview and it is copied with it.
- When a command exits successfully and prints a JSON list or object, a **Table** tab appears next to **Terminal** with the row count. If you turned the switch on, Bridge opens the tab for you.
- Click a column header to sort (numbers, dates and text each sort the right way). Filter across every cell, copy a cell, or copy the rows as CSV.
- Bridge shows the first 5,000 rows; filter to find the rest. Output larger than 20 MB gets no table.
- The table holds only your latest run, in memory. It is never saved or written to history, because command output can contain secrets.

## Principles

- Never hide the command. Every form shows the exact command it will run.
- Never touch credentials. Sign-in runs through `az login` and `pac auth create` in the terminal, so Bridge never sees your passwords or tokens.
- Never run anything on its own. You press Run.
- The command catalog is generated from the CLIs you have installed, not written by hand.
- Works offline. No Bridge cloud service is needed.
- The raw terminal is always one click away.
