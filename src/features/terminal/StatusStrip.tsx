import { useEffect, useState } from "react";
import { CheckCircle, Stop, TerminalWindow, WarningCircle } from "@phosphor-icons/react";
import { formatDuration } from "../../lib/format";
import { ipc } from "../../lib/ipc";
import { modLabel } from "../../lib/platform";
import { useBridge } from "../../lib/store";

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(t);
  }, []);
  // aria-hidden: the live region must not re-announce the ticking timer every 250 ms.
  return (
    <span aria-hidden="true" data-testid="elapsed" className="font-mono text-faint tabular-nums">
      {formatDuration(now - since)}
    </span>
  );
}

export function StatusStrip() {
  const run = useBridge((s) => s.run);
  const shellLabel = useBridge((s) => s.shellLabel);
  let content: React.ReactNode;
  if (!run) {
    content = (
      <>
        <TerminalWindow size={14} weight="regular" className="text-faint" />
        <span className="text-muted">{shellLabel}</span>
        <span className="text-faint">Type here, or press {modLabel()} K to find a command</span>
      </>
    );
  } else if (run.status === "running") {
    content = (
      <>
        <span className="relative flex h-2 w-2" aria-hidden>
          <span className="absolute inline-flex h-full w-full rounded-full bg-accent opacity-60 motion-safe:animate-ping" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-accent" />
        </span>
        <span className="min-w-0 truncate text-fg">
          Running <span className="font-mono text-[12px] text-muted">{run.display}</span>
        </span>
        <Elapsed since={run.startedAt} />
        <button
          type="button"
          onClick={() => void ipc.cancelRun(run.runId).catch(() => {})}
          className="ml-auto flex items-center gap-1.5 rounded-ctl border border-line-strong px-2 py-0.5 text-[12px] text-muted hover:border-danger hover:text-danger"
        >
          <Stop size={12} weight="regular" />
          Stop
        </button>
      </>
    );
  } else if (run.status === "failed") {
    content = (
      <>
        <WarningCircle size={14} weight="regular" className="text-danger" />
        <span className="text-danger">{run.error}</span>
      </>
    );
  } else if (run.exitCode === 0) {
    content = (
      <>
        <CheckCircle size={14} weight="regular" className="text-accent-fg" />
        <span className="text-muted">Done in {formatDuration(run.durationMs ?? 0)}</span>
      </>
    );
  } else {
    content = (
      <>
        <WarningCircle size={14} weight="regular" className="text-danger" />
        <span className="text-danger">
          Exited with code {run.exitCode ?? "unknown"} after {formatDuration(run.durationMs ?? 0)}
        </span>
      </>
    );
  }
  return (
    <div role="status" aria-live="polite" className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-4 text-[12px]">
      {content}
    </div>
  );
}
