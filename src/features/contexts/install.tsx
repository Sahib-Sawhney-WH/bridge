import { useState } from "react";
import { detectPlatform, type Platform } from "../../lib/platform";
import type { Cli } from "../../lib/schema";

const COMMANDS: Record<Platform, Record<Cli, string>> = {
  windows: {
    az: "winget install Microsoft.AzureCLI",
    pac: "winget install Microsoft.PowerAppsCLI",
  },
  macos: {
    az: "brew install azure-cli",
    pac: "dotnet tool install --global Microsoft.PowerApps.CLI.Tool",
  },
  linux: {
    az: "pipx install azure-cli",
    pac: "dotnet tool install --global Microsoft.PowerApps.CLI.Tool",
  },
};

/** The one place the per-platform CLI install commands live. */
export function installCommand(cli: Cli, platform: Platform = detectPlatform()): string {
  return COMMANDS[platform][cli];
}

export const INSTALL_COMMAND: Record<Cli, string> = COMMANDS.windows;

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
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
