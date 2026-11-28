import { useEffect, useRef, useState } from "react";
import { detectPlatform, type Platform } from "../../lib/platform";
import type { Cli } from "../../lib/schema";

export const CORE_CLIS: readonly Cli[] = ["az", "pac"];
export const OPTIONAL_CLIS: readonly Cli[] = ["azd", "func", "kubectl"];

export const CLI_LABELS: Record<Cli, string> = {
  az: "Azure CLI (az)",
  pac: "Power Platform CLI (pac)",
  azd: "Azure Developer CLI (azd)",
  func: "Azure Functions Core Tools (func)",
  kubectl: "Kubernetes CLI (kubectl)",
};

const COMMANDS: Record<Platform, Record<Cli, string>> = {
  windows: {
    az: "winget install Microsoft.AzureCLI",
    pac: "winget install Microsoft.PowerAppsCLI",
    azd: "winget install Microsoft.Azd",
    func: "winget install Microsoft.Azure.FunctionsCoreTools",
    kubectl: "winget install Kubernetes.kubectl",
  },
  macos: {
    az: "brew install azure-cli",
    pac: "dotnet tool install --global Microsoft.PowerApps.CLI.Tool",
    azd: "brew install azd",
    func: "brew install azure-functions-core-tools@4",
    kubectl: "brew install kubectl",
  },
  linux: {
    az: "pipx install azure-cli",
    pac: "dotnet tool install --global Microsoft.PowerApps.CLI.Tool",
    azd: "brew install azd",
    func: "npm install -g azure-functions-core-tools@4",
    kubectl: "sudo snap install kubectl --classic",
  },
};

/** The one place the per-platform CLI install commands live. */
export function installCommand(cli: Cli, platform: Platform = detectPlatform()): string {
  return COMMANDS[platform][cli];
}

export const INSTALL_COMMAND: Record<Cli, string> = COMMANDS.windows;

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current); }, []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };
  return (
    <button type="button" className="text-accent-fg hover:underline" onClick={() => void copy()}>
      {copied ? "Copied" : label}
    </button>
  );
}
