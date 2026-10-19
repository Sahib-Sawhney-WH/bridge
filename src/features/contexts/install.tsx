import { useState } from "react";
import type { Cli } from "../../lib/schema";

/** The one place the winget install commands live. */
export const INSTALL_COMMAND: Record<Cli, string> = {
  az: "winget install Microsoft.AzureCLI",
  pac: "winget install Microsoft.PowerAppsCLI",
};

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
