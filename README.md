# Bridge

Find an `az`, `pac`, `azd`, `func` or `kubectl` command by describing what you want to do, fill in a form that shows the exact command as you type, and run it in the built-in terminal.

## Download and install

Pre-built installers for **Windows 11**, **macOS 12+ (Apple Silicon)** and **Linux (x86_64)** are published on the [**Releases page**](https://github.com/Sahib-Sawhney-WH/bridge/releases/latest):

| Platform | File | Notes |
|---|---|---|
| **Windows 11 (x64)** | `Bridge_<version>_x64_en-US.msi` | Per-machine installer (~10 MB; uses Windows 11's built-in WebView2, suited to Intune) |
| **macOS 12+ (Apple Silicon)** | `Bridge_<version>_aarch64.dmg` | Drag **Bridge** to Applications |
| **Linux (x86_64)** | `Bridge_<version>_amd64.deb` | Debian / Ubuntu: `sudo apt install ./Bridge_<version>_amd64.deb` |
| **Linux (x86_64)** | `Bridge_<version>_amd64.AppImage` | Portable: `chmod +x Bridge_*.AppImage && ./Bridge_*.AppImage` |

Every release includes `SHA256SUMS.txt` so you can verify downloads before installing.

> **Code signing:** Free code signing for Windows open-source releases is provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/) *(application pending — until signed releases are live, Windows SmartScreen will prompt "More info → Run anyway" and macOS Gatekeeper may require `xattr -dr com.apple.quarantine /Applications/Bridge.app` on first launch)*. Organizations deploying Bridge internally can also sign builds in their own CI using the [Signing](#signing) variables below.
>
> **Code signing policy & privacy:** Official release binaries are built solely from this public repository via GitHub Actions. Committers, reviewers, and approvers: **Sahib Sawhney (`Sahib-Sawhney-WH`)**. Bridge collects zero telemetry — see [PRIVACY.md](PRIVACY.md).

## Requirements

Bridge runs on **Windows 11**, **macOS 12+** and **Linux**.

- **Azure CLI (`az`):**
  - Windows: `winget install Microsoft.AzureCLI`
  - macOS: `brew install azure-cli`
  - Linux: `pipx install azure-cli` (or your distribution's `azure-cli` package)
- **Power Platform CLI (`pac`):**
  - Windows: `winget install Microsoft.PowerAppsCLI` (or `dotnet tool install --global Microsoft.PowerApps.CLI.Tool`)
  - macOS / Linux: `dotnet tool install --global Microsoft.PowerApps.CLI.Tool`
- **Optional CLIs** (appear in the palette automatically when installed):
  - **Azure Developer CLI (`azd`):** `winget install Microsoft.Azd` (Windows), `brew install azd` (macOS/Linux)
  - **Azure Functions Core Tools (`func`):** `winget install Microsoft.Azure.FunctionsCoreTools` (Windows), `brew install azure-functions-core-tools@4` (macOS), `npm install -g azure-functions-core-tools@4` (Linux)
  - **Kubernetes CLI (`kubectl`):** `winget install Kubernetes.kubectl` (Windows), `brew install kubectl` (macOS), `sudo snap install kubectl --classic` (Linux, or `az aks install-cli`)
- **For development:** Rust (rustup), Node 24 or later, pnpm, plus platform build tools (Windows: Visual Studio Build Tools with C++; macOS: Xcode Command Line Tools; Linux: `libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `patchelf`, `libssl-dev`, `libxdo-dev`, `libdbus-1-dev`, `build-essential`).

## Develop

```powershell
pnpm install
pnpm tauri dev                                    # run the app
pnpm test                                         # UI tests (Vitest)
cargo test --manifest-path src-tauri/Cargo.toml --features dev-bins   # Rust tests
pnpm e2e                                          # builds the debug app, then runs Playwright against it
pnpm catalog:build                                # refresh the bundled command snapshot from your installed CLIs
pnpm lint; pnpm typecheck
pnpm release                                      # release build: platform installers (see Installing and updating)
```

`pnpm e2e` needs `cargo` on your PATH. Its screenshots of every UI state land in `test-results/screens/`.

## Contexts and guardrails

- Each non-default context isolates Azure (`AZURE_CONFIG_DIR`), Kubernetes (`KUBECONFIG=~/.bridge/contexts/<id>/kube/config`) and Azure Developer CLI (`AZD_CONFIG_DIR=~/.bridge/contexts/<id>/azd`), so you can stay signed in to several client tenants and AKS clusters at once. `func` inherits `AZURE_CONFIG_DIR`. The Default context uses your normal `~/.azure`, `~/.kube/config` and `~/.azd`.
- When `kubectl` is installed, a **Cluster** switcher appears in the top bar to switch Kubernetes contexts inside the active Bridge context (`kubectl config use-context`). Running `az aks get-credentials` in a context writes straight to that context's kubeconfig.
- pac profiles are machine-wide, so a context only remembers which profile and environment to select.
- High-risk commands (including `kubectl delete`, `drain`, `cordon`, `replace --force`, and `azd down`) ask you to press Run twice. In a production context they ask you to type the resource name instead.
- Secret flags (`--password`, `--token`, `--client-key`, `kubectl create secret --from-literal`, and `azd env set` values) are masked in previews, history and logs.
- Limit: commands you type yourself in the terminal pane are not checked. That pane is the raw terminal.

## Live dropdowns

Some fields (resource group, location, subscription, key vault, Power Platform environment, Kubernetes namespace and context, `azd` environment) offer a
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

- Commands that can print JSON show a **Show results as a table** switch. Turning it on adds `-o json` (`az`, `kubectl`), `--output json` (`azd`), or `--json` (`pac`) to the command, so you see it in the preview and it is copied with it.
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
- **Team runbook libraries.** Mount shared or Git-synced folders in **Settings → Runbook libraries** (or push organization-wide read-only folders via `policy.json`'s `runbookLibraries`). Team runbooks appear grouped by library in the palette's Runbooks tab, open read-only by default (with full Run, Run all, and Export support), offer **Copy to Personal** when you want an editable copy, and include a manual **Refresh** button (`git pull --ff-only`) for Git-backed folders.
- **Hand-written comments.** Bridge edits the YAML in place, so comments, key order and quoting survive an update from the app, and line endings are kept. Apart from the parts you changed, only two things change: the spacing inside flow brackets becomes `[ "az" ]`, and a comment at the very end of the file gets a blank line before it.

### Passing results between steps

A step can keep one part of its result for the steps after it, and a later step can run once for each item of a kept list. Nothing runs by itself: keeping a value never starts a step, and a loop starts only when you press its **Run** button (or Run all).

- **Keep a value.** Run the step, open the **Table** tab, click a cell and press **Use this in later steps**. Or press **Keep from the result…** on the step and pick or type the field name (for `pac admin create` and `az ad group member list` Bridge suggests fields). Choose a variable name; later steps use it as `${name}`. The step must ask for JSON output (`-o json` for `az`/`kubectl`, `--output json` for `azd`, `--json` for `pac`); if it doesn't, the dialog offers **Show results as a table**, which adds it. Only JSON results can be kept.
- **Where the value lives.** The value appears in the variable panel the moment the step finishes, and you can edit it. It is held in memory only, and closing the runbook clears it. Switching context clears every kept value too (typed values stay), because a value from one tenant must never reach a command in another: the runbook says "Kept values were cleared because you switched context. Run the keeping steps again." A keeping step that is still running when you switch keeps nothing. The YAML file records the field name (`env: EnvironmentId`), never the value. A step that keeps a value always stops the run if it fails, because later steps need it.
- **One value or a list.** A single value needs exactly one row with a value: "expected one EnvironmentId, found 3" or "found none" stops Run all with that message, and the step shows **Needs attention**. A list collects the field from every row, one item per line, skipping empty values. Nested fields use dots (`properties.provisioningState`). A field whose own name contains a dot can't be kept.
- **For each.** Set `forEach` on a step to a list variable and Bridge runs the step once per item, with that item in place of the variable. You see the template command and every item's command before you run: under the step, and in Run all's confirmation. When the list is kept by an earlier step in the same Run all, its items aren't known until that step runs, so the confirmation says which step fills them in and each item's command shows under the loop step as soon as it does. If any item would read as a flag (it starts with `-` and isn't a negative number), Bridge refuses the whole loop before any item runs, with the same message as the scripts. An empty list (only blank lines or spaces) stops with "Fill in Team members.", in the app and in every export. A failed item doesn't stop the others: you get "3 of 20 failed", the failed items, and **Copy failed items**. **Stop after this item** ends a loop early. Each item has its own guardrail check and its own history row ("Team setup · step 3 · item 2"). A high-risk loop, like any high-risk step, keeps Run all from starting. Run the loop from its own button, which asks for one confirmation that lists every item; in a production context you also type the number of items. If the context changes while a confirmed loop runs, the loop stops before the next item.
- **Secrets.** A field whose name looks secret (such as password, secret, token, credential or connection string, or a name ending in key or keys) is kept as a secret variable automatically. It is masked as `••••` in the Table, the variable panel and every command preview, and it is never written to the YAML file, history, a log or an export. A secret can only be used with a flag that takes a secret, and can't be a list.
- **In the file.**

  ```yaml
  variables:
    env: { label: Environment }
    members: { label: Team members, list: true }
  steps:
    - title: Create the environment
      argv: ["pac", "admin", "create", "--name", "c2-sandbox", "--json"]
      keep:
        env: EnvironmentId
    - title: Add each member
      argv: ["pac", "admin", "assign-user", "--environment", "${env}", "--user", "${members}", "--role", "Basic User"]
      forEach: members
  ```

  Bridge refuses a few combinations when it loads the file, each with a plain message: a default on a list or a kept variable, a kept variable used before its step, a keeping step that doesn't ask for JSON, and a secret-looking field kept into a non-secret variable.
- **In exports.** The PowerShell export reads kept values with `ConvertFrom-Json`. The bash and CI exports use `jq` 1.6 or newer, and the script checks for it before it runs anything. Kept values are never inputs or environment reads, secrets are never echoed, and output of a step that keeps a secret is never printed. A script with a loop ends with a non-zero exit status when any item failed. A runbook without `keep` or `forEach` exports the same script text as before. Its PowerShell export preview can show more warnings than before, because the list of characters cmd changes now also has `"`, `!`, `(`, `)` and line breaks (for example a JMESPath `--query "[?contains(name,'x')]"`).

### Known limitations

- **PowerShell exports and cmd.** On Windows, PowerShell runs `az` through `az.cmd` (and MSI-installed `pac` or npm-installed `func` through `.cmd` shims), so a value containing `&`, `|`, `<`, `>`, `^`, `%`, `"`, `!`, `(`, `)` or a line break can be split, changed or cut short. A `)` stops az.cmd with an error; a line break silently drops the arguments after it. The export preview warns about each affected value, and a kept value or loop item that contains one of these (or a carriage return) stops the script before it uses it; the message names the step and the field, never the value. A kept value or loop item that contains a space and ends in `\` is refused the same way: Windows PowerShell 5.1 passes it as `"a b\"`, which cmd reads as an escaped quote, so the arguments after it are silently lost. PowerShell 7.3 and later pass arguments to `.cmd` shims the same way as 5.1, unless the script sets `$PSNativeCommandArgumentPassing = 'Standard'` (the export does that only when it needs PowerShell 7.3). Values you type when you run a step can hit the same problem. The bash export (Git Bash) and the CI exports (Linux runners) are not affected.
- **PowerShell versions.** The PowerShell export adds `#Requires -Version 7.3` only when a value contains `"`, is empty, or ends in `\` after a space or a variable. Otherwise it runs on Windows PowerShell 5.1. Values you type at run time can still hit 5.1's dropped empty arguments and stripped quotes.
- **Environment variable names.** Exports read environment variables only under names that start with `RB_`: the variable name in capitals with `RB_` in front, for example `RB_VAULT` for a variable called `vault`. The bash export reads every variable this way. The PowerShell export takes variables as parameters (`-vault`), and reads a secret from `$env:RB_VAULT` before it asks for it. The GitHub Actions and Azure DevOps exports pass inputs, parameters and secrets to each step this way, so name the secret `RB_VAULT`. The prefix means a variable that is already set on the machine, such as `HOSTNAME`, `NAME` or `USERNAME`, can never stand in for a runbook value.
- **CI exports.** A CI step that needs a secret stops before its command when the secret is missing. The CI exports don't sign in for you, so add an `azure/login` step (or `pac auth`) yourself.
- **Kept values in exports.** The scripts read kept values with `jq` (bash, CI) or `ConvertFrom-Json` (PowerShell), so a few results can read differently than in the app: output with several JSON documents in a row, numbers written in another form (`1.0` may become `1`), and keys that differ only in case (the PowerShell export stops on those). PowerShell 7's `ConvertFrom-Json` also turns date-like strings into dates, so a kept date may print differently in the `.ps1` export than in the app. bash's `$( )` drops trailing line breaks from a single kept value, while the app keeps them. Trimming list items treats a few unusual Unicode characters differently in the app, `jq` and PowerShell (for example U+FEFF and U+0085). A kept value or loop item that would start an argument with `-` (except negative numbers) is refused, in the app and in the scripts, because it would read as a flag: a loop with such an item runs no item at all, and a kept list with one stops the scripts at its keeping step. Put the value inside the argument instead, for example `--flag=${x}`.
- **Very large results.** Bridge drops command output over 20 MB instead of holding it, so a step that prints that much has no Table and nothing to keep.
- **Lists in CI exports.** A list input in a GitHub Actions or Azure DevOps export is one comma-separated string, so an item that contains a comma can't be passed through it.
- **Which fields Bridge suggests.** The field list in the keep dialog exists only for `pac admin create` and `az ad group member list`. For any other command, run it once and pick a cell in the Table, or type the field name.
- **`pac admin create` needs a newer pac.** pac 2.13.1 and earlier have no `--json` on `pac admin create`, so Bridge can't offer fields for it and says to update pac; the current Microsoft documentation lists the option. The field names `EnvironmentId` and `EnvironmentUrl` come from the design and are unverified until checked against a live pac. If one is wrong, pick the real field from the Table instead.

## Settings and themes

- Press **Ctrl+,** (**Cmd+,** on macOS) or pick **Settings** in the palette to open Settings. **Esc** closes it.
- **Audit export:** Open **Export audit…** from the palette's History tab or Settings to filter execution history by date range, context, CLI, outcome, production flag, or command text, and export redacted logs to **CSV** (with spreadsheet formula neutralization), **JSON**, or **JSON Lines (JSONL)**. Secret values are never stored or exported.
- **AI assist (optional):** Off by default with zero network calls. Enable in **Settings → AI assist** using **Azure OpenAI / Microsoft Foundry** (defaults to Entra ID via `az account get-access-token` with zero stored keys), a **Local** loopback OpenAI-compatible server (`http://localhost` / `127.0.0.1` / `[::1]` for Ollama or Foundry Local, 100% offline), or an **OpenAI-compatible HTTPS** endpoint (API key stored only in your OS credential store or `BRIDGE_AI_API_KEY`, never in `settings.json`). In the palette, click **Ask AI** (`Shift+Enter`) to get 1–3 catalog-grounded command suggestions; Bridge sends only your question and up to 20 matching non-secret command schemas, drops unknown commands/flags and all secret parameters in Rust, and only pre-fills the form without ever auto-running. Administrators can lock AI off (`allowAi: false`) or restrict origins (`allowedAiEndpoints`) in `policy.json`.
- **Keyboard shortcuts:** macOS uses **Cmd** (**Cmd+K**, **Cmd+Enter**, **Cmd+`**, **Cmd+,**, **Cmd+O**, and **Cmd+C**/**Cmd+V** in the terminal so **Ctrl+C** and **Ctrl+K** keep working in your shell). Windows and Linux use **Ctrl**.
- **Theme:** System, Light or Dark. System follows your OS and changes while Bridge is open. A change applies at once, with no restart. The terminal follows the theme.
- **Default shell:** chooses the shell opened in the built-in terminal (Automatic uses Windows PowerShell 5.1 on Windows, `$SHELL` falling back to `/bin/zsh` on macOS and `/bin/bash` on Linux, and offers installed alternatives including `pwsh`). Changing it restarts the embedded shell.
- Settings are stored in `~/.bridge/settings.json`. If the file is damaged, Bridge starts with defaults and leaves the file alone until you change a setting.
- **Data folder:** set the `BRIDGE_HOME` environment variable to keep all of Bridge's data (settings, history, contexts, runbooks and the catalog cache) somewhere other than `~/.bridge`, for example on a portable drive.

## Installing and updating

`pnpm release` (Node 24 and Rust) builds platform installers under `src-tauri/target/release/bundle/`:

- **Windows:** `msi/` (per-machine MSI with embedded WebView2 bootstrapper, ~10 MB, suited to Intune) and `msix/` (built by `scripts/package-msix.ps1`; published in CI only when signing is enabled, because Windows rejects unsigned MSIX packages).
- **macOS:** `dmg/` and `macos/` (`.app`, plus `.app.tar.gz` when updater signing keys are set).
- **Linux:** `appimage/` (`.AppImage`) and `deb/` (`.deb`).

Pushing a version tag (`git tag v1.0.0 && git push origin v1.0.0`) runs [`.github/workflows/build.yml`](.github/workflows/build.yml) across Windows, macOS and Linux, verifies all test suites, generates `SHA256SUMS.txt`, and publishes every installer to GitHub Releases.

Unsigned builds work and print one warning (`Unsigned build: set BRIDGE_SIGN_MODE to sign it.` on Windows, or `Unsigned build: set APPLE_SIGNING_IDENTITY to sign it.` on macOS). In CI, pull requests from forks and Dependabot get no secrets, so they build unsigned.

### Signing

Set these environment variables before `pnpm release`. Never commit certificates or secrets. In CI, use secret stores (see `.github/workflows/build.yml`).

| Variable | Meaning |
|---|---|
| `BRIDGE_SIGN_MODE` | Windows: `signtool` (a certificate in your store) or `trusted-signing` (Azure Trusted Signing). Empty means unsigned. |
| `BRIDGE_CERT_THUMBPRINT` | Windows `signtool` mode: the certificate's 40-character thumbprint. |
| `BRIDGE_TIMESTAMP_URL` | Windows `signtool` mode: optional RFC 3161 timestamp server. Defaults to `http://timestamp.digicert.com`. |
| `BRIDGE_TS_ENDPOINT`, `BRIDGE_TS_ACCOUNT`, `BRIDGE_TS_PROFILE` | Windows `trusted-signing` mode: the endpoint, account and certificate profile. Needs `artifact-signing-cli` (`cargo install artifact-signing-cli --version 0.11.0 --locked`) and `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` and `AZURE_TENANT_ID` in the environment. |
| `BRIDGE_MSIX_PUBLISHER` | Windows: required when signing. It must match the signing certificate's subject exactly, or the MSIX won't install. |
| `APPLE_SIGNING_IDENTITY` | macOS: signing identity (for example `Developer ID Application: ...`). In CI also set `APPLE_CERTIFICATE` (base64 `.p12`) and `APPLE_CERTIFICATE_PASSWORD`. |
| `APPLE_API_KEY`, `APPLE_API_ISSUER`, `APPLE_API_KEY_PATH` | macOS notarization via App Store Connect API key (or use `APPLE_ID`, `APPLE_PASSWORD` and `APPLE_TEAM_ID`). In CI, `APPLE_API_KEY_BASE64` writes `APPLE_API_KEY_PATH` into a temp file that is deleted after the build. |
| `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | The updater signing key (below). With it set, the build also makes the signed update files. |
| `BRIDGE_UPDATER_PUBKEY` | The updater public key. Set it at build time, or the app can never install an update. |

### Updates

- **Off by default.** With no update address, Bridge makes no network calls of its own.
- Turn them on by typing an address in **Settings, Check for updates from** (it must start with `https://`). Bridge then checks at startup and every 24 hours, and shows **Update available** in the bar at the top. **Check now** in Settings checks right away. Nothing installs until you click **Install and restart**, and never during a run. Installing closes Bridge, including the terminal session.
- **Policy:**
  - Windows: `C:\ProgramData\Bridge\policy.json` (resolved from the machine-wide `HKLM\...\ProfileList\ProgramData` registry value rather than a user-overridable environment variable; `HKLM\Software\Policies\Bridge\PolicyPath` can point to another file, and `HKLM\Software\Policies\Bridge\UpdateUrl` remains supported and overrides `updateUrl`).
  - macOS and Linux: `/etc/bridge/policy.json`.
  - Supported fields (`"version": 1`): `updateUrl`, `blockedCommands` (`[{ "pattern": "az role assignment delete", "reason": "..." }]`), `requireTypedConfirm`, `productionTenants`, `productionSubscriptions`, `productionKubeContexts` (supports `*` wildcards), `allowAi`, `allowedAiEndpoints`, and `runbookLibraries`.
  - On all platforms, policy wins and locks managed fields. A present but unreadable or invalid policy file fails closed (updates off, AI off, and commands blocked until fixed).
- **Keys:** generate them with `pnpm tauri signer generate -w ~/.tauri/bridge.key`. Keep the private key out of the repo. Set `BRIDGE_UPDATER_PUBKEY` to the content of the `.pub` file when you build.
- **Update server:** serve Tauri's static JSON over https: `version`, then per-platform `.url` and `.signature` entries (`windows-x86_64`, `darwin-aarch64`/`darwin-x86_64`, `linux-x86_64`, `linux-x86_64-deb`).
- **Per-machine MSI:** updating needs admin rights, so Windows shows a UAC prompt. Intune-managed fleets should leave the update address empty and push updates through Intune.
- **MSIX:** installs never update themselves. Updates come from App Installer or Intune.

## Principles

- Never hide the command. Every form shows the exact command it will run.
- Never touch credentials. Sign-in runs through the CLI itself (`az login`, `pac auth create`, `azd auth login`) in the terminal, so Bridge never sees your passwords or tokens.
- Never run anything on its own. You press Run.
- The command catalog is generated from the CLIs you have installed, not written by hand.
- Works offline. No Bridge cloud service is needed.
- The raw terminal is always one click away.
