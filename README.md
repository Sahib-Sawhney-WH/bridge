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

- Commands that can print JSON show a **Show results as a table** switch. Turning it on adds `-o json` (az) or `--json` (pac) to the command, so you see it in the preview and it is copied with it.
- When a command exits successfully and prints a JSON list or object, a **Table** tab appears next to **Terminal** with the row count. If you turned the switch on, Bridge opens the tab for you.
- pac prints most lists as a text table. When a pac command exits successfully, Bridge reads that table too and shows it in the **Table** tab.
- Click a column header to sort (numbers, dates and text each sort the right way). Filter across every cell, copy a cell, or copy the rows as CSV.
- Bridge shows the first 5,000 rows; filter to find the rest. Output larger than 20 MB gets no table.
- The table holds only your latest run, in memory. It is never saved or written to history, because command output can contain secrets.
- Known limits:
  - A pac command with no `--json` option gets no switch. Some generated Power Platform API groups don't list `--json`. If one prints a text table, Bridge still shows it in the Table tab.
  - Emoji and some other symbols, or wide characters such as Chinese or Japanese, can shift cells in pac text tables.
  - If you load a pac run from history, the form's own `--json` box is ticked too. Turning the switch off leaves `--json` in the command. Untick the box to drop it.

## Runbooks

A runbook is a list of commands you run again and again, saved as a YAML file in `~/.bridge/runbooks`. The file is the source of truth: you can edit it by hand, keep it in git and share it with your team.

- **Add steps.** Click **Add to runbook** on a form, or press Alt+Enter on a row in the palette's History tab. Pick a runbook or create one. Nothing runs when you add a step. Secret values (passwords, keys) become secret variables, so they are never saved.
- **Make a value a variable.** In a step, click a value chip and choose **Make a variable**. The old value becomes the default. You can use the variable in every step that has the same value.
- **Run step by step.** Open a runbook from the palette's Runbooks tab (Ctrl+K, then Tab twice). Fill in the variables, then press **Run** on a step. Each run goes through the same guardrails and history as a run from the form. **Run all** asks once, stops at the first failure (unless a step says otherwise), and is blocked while any step is high risk.
- **Export.** **Export…** writes the runbook as a PowerShell script, a bash script, a GitHub Actions workflow or an Azure DevOps pipeline. You see the script before you save it. Secrets are never written to a file: scripts read them from environment variables, ask for them with `Read-Host -AsSecureString`, or take them from CI secrets.
- **Import.** The palette's Runbooks tab has **Import…** (Ctrl+O). Bridge copies the file into your folder and warns about commands or flags it doesn't know. Warnings never block an import.
- **Hand-written comments.** Bridge edits the YAML in place, so comments, key order and quoting survive an update from the app, and line endings are kept. Apart from the parts you changed, only two things change: the spacing inside flow brackets becomes `[ "az" ]`, and a comment at the very end of the file gets a blank line before it.

### Known limitations

- **PowerShell exports and cmd.** On Windows, PowerShell runs `az` through `az.cmd` (and an MSI-installed `pac` through `pac.cmd`), so a value containing `&`, `|`, `<`, `>`, `^` or `%` can be split or changed. The export preview warns about each affected value. Values you type when you run a step can hit the same problem. The bash export (Git Bash) and the CI exports (Linux runners) are not affected.
- **PowerShell versions.** The PowerShell export adds `#Requires -Version 7.3` only when a value contains `"`, is empty, or ends in `\` after a space or a variable. Otherwise it runs on Windows PowerShell 5.1. Values you type at run time can still hit 5.1's dropped empty arguments and stripped quotes.
- **Environment variable names.** Exports read environment variables only under names that start with `RB_`: the variable name in capitals with `RB_` in front, for example `RB_VAULT` for a variable called `vault`. The bash export reads every variable this way. The PowerShell export takes variables as parameters (`-vault`), and reads a secret from `$env:RB_VAULT` before it asks for it. The GitHub Actions and Azure DevOps exports pass inputs, parameters and secrets to each step this way, so name the secret `RB_VAULT`. The prefix means a variable that is already set on the machine, such as `HOSTNAME`, `NAME` or `USERNAME`, can never stand in for a runbook value.
- **CI exports.** A CI step that needs a secret stops before its command when the secret is missing. The CI exports don't sign in for you, so add an `azure/login` step (or `pac auth`) yourself.

## Principles

- Never hide the command. Every form shows the exact command it will run.
- Never touch credentials. Sign-in runs through `az login` and `pac auth create` in the terminal, so Bridge never sees your passwords or tokens.
- Never run anything on its own. You press Run.
- The command catalog is generated from the CLIs you have installed, not written by hand.
- Works offline. No Bridge cloud service is needed.
- The raw terminal is always one click away.
