import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "@phosphor-icons/react";
import { type BuiltCommand, displayTokens, formatForDisplay } from "../../lib/argv";

const tone: Record<string, string> = {
  program: "text-fg", path: "text-fg", flag: "text-accent-fg", value: "text-muted", secret: "text-faint",
};

export function Preview({ built }: { built: BuiltCommand }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current); }, []);
  const copy = async () => {
    try {
      // Secrets never reach the clipboard.
      await navigator.clipboard.writeText(formatForDisplay(built, "'<secret>'"));
      setCopied(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="flex items-start gap-2 rounded-ctl border border-line bg-sunken px-3 py-2.5">
      <p aria-label="Command preview" aria-live="polite" className="min-w-0 flex-1 font-mono text-[12px] leading-relaxed break-words">
        {displayTokens(built).map((t, i) => (
          <span key={i} className={tone[t.kind]}>
            {i > 0 && " "}
            {t.text}
          </span>
        ))}
      </p>
      <button
        type="button"
        onClick={() => void copy()}
        title="Copy command (secret values are left out)"
        className="flex shrink-0 items-center gap-1 rounded-ctl px-1.5 py-0.5 text-[12px] text-faint hover:bg-raised hover:text-muted"
      >
        {copied ? <Check size={14} weight="regular" /> : <Copy size={14} weight="regular" />}
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}
