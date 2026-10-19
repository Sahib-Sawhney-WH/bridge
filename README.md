# Bridge

Find an `az` or `pac` command by describing what you want to do, fill in a form that shows the exact command as you type, and run it in the built-in terminal.

## Requirements (Windows 11)

- Azure CLI: `winget install Microsoft.AzureCLI`
- Power Platform CLI: `winget install Microsoft.PowerAppsCLI`
- For development: Rust (rustup), Visual Studio Build Tools with C++, Node 24 or later, pnpm

## Develop

```powershell
pnpm install
pnpm tauri dev                                    # run the app
pnpm test                                         # UI tests (Vitest)
cargo test --manifest-path src-tauri/Cargo.toml --features dev-bins   # Rust tests
pnpm e2e                                          # builds the debug app, then runs Playwright against it
pnpm catalog:build                                # refresh the bundled command snapshot from your installed CLIs
pnpm lint; pnpm typecheck
pnpm release                                      # release build: MSI and MSIX (see Installing and updating)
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

- **PowerShell exports and cmd.** On Windows, PowerShell runs `az` through `az.cmd` (and an MSI-installed `pac` through `pac.cmd`), so a value containing `&`, `|`, `<`, `>`, `^`, `%`, `"`, `!`, `(`, `)` or a line break can be split, changed or cut short (a `)` or a line break can silently drop the arguments after it). The export preview warns about each affected value. Values you type when you run a step can hit the same problem. The bash export (Git Bash) and the CI exports (Linux runners) are not affected.
- **PowerShell versions.** The PowerShell export adds `#Requires -Version 7.3` only when a value contains `"`, is empty, or ends in `\` after a space or a variable. Otherwise it runs on Windows PowerShell 5.1. Values you type at run time can still hit 5.1's dropped empty arguments and stripped quotes.
- **Environment variable names.** Exports read environment variables only under names that start with `RB_`: the variable name in capitals with `RB_` in front, for example `RB_VAULT` for a variable called `vault`. The bash export reads every variable this way. The PowerShell export takes variables as parameters (`-vault`), and reads a secret from `$env:RB_VAULT` before it asks for it. The GitHub Actions and Azure DevOps exports pass inputs, parameters and secrets to each step this way, so name the secret `RB_VAULT`. The prefix means a variable that is already set on the machine, such as `HOSTNAME`, `NAME` or `USERNAME`, can never stand in for a runbook value.
- **CI exports.** A CI step that needs a secret stops before its command when the secret is missing. The CI exports don't sign in for you, so add an `azure/login` step (or `pac auth`) yourself.
- **Kept values in exports.** The scripts read kept values with `jq` (bash, CI) or `ConvertFrom-Json` (PowerShell), so a few results can read differently than in the app: output with several JSON documents in a row, numbers written in another form (`1.0` may become `1`), and keys that differ only in case (the PowerShell export stops on those).
- **Very large results.** Keeping values from a result over 20 MB isn't supported: Bridge drops the output instead of holding it.
- **Lists in CI exports.** A list input in a GitHub Actions or Azure DevOps export is one comma-separated string, so an item that contains a comma can't be passed through it.
- **Kept values and cmd.** On Windows, a PowerShell export stops before it uses a kept value or a loop item that contains `&`, `|`, `<`, `>`, `^`, `%`, `"`, `!`, `(`, `)`, a line break or a carriage return, because `az.cmd` and `pac.cmd` would run or change it. The message names the step and the field, never the value.

## Settings and themes

- Press **Ctrl+,** or pick **Settings** in the palette to open Settings. **Esc** closes it.
- **Theme:** System, Light or Dark. System follows Windows and changes while Bridge is open. A change applies at once, with no restart. The terminal follows the theme.
- Settings are stored in `~/.bridge/settings.json`. If the file is damaged, Bridge starts with defaults and leaves the file alone until you change a setting.
- **Data folder:** set the `BRIDGE_HOME` environment variable to keep all of Bridge's data (settings, history, contexts, runbooks and the catalog cache) somewhere other than `~/.bridge`, for example on a portable drive.

## Installing and updating

`pnpm release` (Node 24, Rust, WiX and the Windows SDK) builds two installers under `src-tauri/target/release/bundle/`:

- `msi/`: a per-machine MSI. It bundles WebView2 offline, so each MSI is about 210 MB, and it installs on air-gapped machines. It suits Intune.
- `msix/`: an MSIX, built from the same release build by `scripts/package-msix.ps1`.

Unsigned builds work and print one warning: `Unsigned build: set BRIDGE_SIGN_MODE to sign it.` In CI, pull requests from forks and Dependabot get no secrets, so they build unsigned.

### Signing

Set these environment variables before `pnpm release`. Never commit certificates or secrets. In CI, use secret stores (see `.github/workflows/build.yml`).

| Variable | Meaning |
|---|---|
| `BRIDGE_SIGN_MODE` | `signtool` (a certificate in your store) or `trusted-signing` (Azure Trusted Signing). Empty means unsigned. |
| `BRIDGE_CERT_THUMBPRINT` | `signtool` mode: the certificate's 40-character thumbprint. |
| `BRIDGE_TIMESTAMP_URL` | `signtool` mode: optional RFC 3161 timestamp server. Defaults to `http://timestamp.digicert.com`. |
| `BRIDGE_TS_ENDPOINT`, `BRIDGE_TS_ACCOUNT`, `BRIDGE_TS_PROFILE` | `trusted-signing` mode: the endpoint, account and certificate profile. Needs `artifact-signing-cli` (`cargo install artifact-signing-cli --version 0.11.0 --locked`) and `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` and `AZURE_TENANT_ID` in the environment. |
| `BRIDGE_MSIX_PUBLISHER` | Required when signing. It must match the signing certificate's subject exactly, or the MSIX won't install. |
| `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | The updater signing key (below). With it set, the build also makes the signed update files. |
| `BRIDGE_UPDATER_PUBKEY` | The updater public key. Set it at build time, or the app can never install an update. |

### Updates

- **Off by default.** With no update address, Bridge makes no network calls of its own.
- Turn them on by typing an address in **Settings, Check for updates from** (it must start with `https://`). Bridge then checks at startup and every 24 hours, and shows **Update available** in the bar at the top. **Check now** in Settings checks right away. Nothing installs until you click **Install and restart**, and never during a run. Installing closes Bridge, including the terminal session.
- **Policy:** an administrator can set `HKLM\Software\Policies\Bridge\UpdateUrl` (REG_SZ). The policy wins and locks the field. An empty policy value turns updates off.
- **Keys:** generate them with `pnpm tauri signer generate -w ~/.tauri/bridge.key`. Keep the private key out of the repo. Set `BRIDGE_UPDATER_PUBKEY` to the content of the `.pub` file when you build.
- **Update server:** serve Tauri's static JSON over https: `version`, then `platforms.windows-x86_64.url` and `.signature`.
- **Per-machine MSI:** updating needs admin rights, so Windows shows a UAC prompt. Intune-managed fleets should leave the update address empty and push updates through Intune.
- **MSIX:** installs never update themselves. Updates come from App Installer or Intune.

## Principles

- Never hide the command. Every form shows the exact command it will run.
- Never touch credentials. Sign-in runs through `az login` and `pac auth create` in the terminal, so Bridge never sees your passwords or tokens.
- Never run anything on its own. You press Run.
- The command catalog is generated from the CLIs you have installed, not written by hand.
- Works offline. No Bridge cloud service is needed.
- The raw terminal is always one click away.
