# Privacy Policy

Bridge is an offline-first desktop application maintained by Sahib Sawhney.

## Data collection

Bridge collects **no telemetry, analytics, crash reports, or usage tracking**. The application does not contact any Bridge-operated server.

## Local storage

All application data stays on your device under `~/.bridge` (or the directory set by `BRIDGE_HOME`):

- **Settings** (`settings.json`): theme, default shell, optional update URL, mounted runbook library paths, and non-secret AI endpoint configuration.
- **Execution history** (`history.db`): command metadata and redacted argument lists. Secret flags (`--password`, `--token`, `--client-key`, etc.) are masked before writing to history and audit exports.
- **Contexts** (`contexts/`): isolated CLI configuration directories (`AZURE_CONFIG_DIR`, `KUBECONFIG`, `AZD_CONFIG_DIR`). Sign-in runs directly through the installed CLIs (`az`, `pac`, `azd`); Bridge never reads or stores your CLI credentials.
- **Runbooks** (`runbooks/`): user-authored YAML files. Secret values are kept in memory only and never written to YAML or exported scripts.

## Optional network activity

By default, Bridge makes **zero network calls of its own** (only the CLIs you explicitly invoke communicate with Azure, Power Platform, or Kubernetes). Network requests from Bridge itself occur only when you explicitly enable or trigger them:

- **Updates (off by default):** only contacts the HTTPS update endpoint you (or your organization's `policy.json`) configure.
- **AI assist (off by default):** only contacts the Azure OpenAI / Microsoft Foundry, local loopback, or HTTPS OpenAI-compatible endpoint you configure, and only when you press **Ask AI**. Optional API keys are stored in your OS credential store (Windows Credential Manager, macOS Keychain, or Linux Secret Service), never in `settings.json`.
- **Team runbook library refresh:** runs `git pull --ff-only` only when you click **Refresh** on a Git-backed library folder.

## Contact

Questions or privacy concerns can be opened as an issue at https://github.com/Sahib-Sawhney-WH/bridge/issues.
