import { MagnifyingGlass } from "@phosphor-icons/react";
import { useBridge } from "../../lib/store";

export function FormPane() {
  const command = useBridge((s) => s.command);
  const setPaletteOpen = useBridge((s) => s.setPaletteOpen);
  if (command) return <div className="p-6 text-muted">Form lands in Task 13.</div>;
  return (
    <section aria-label="Command form" className="flex h-full flex-col justify-center px-10">
      <h2 className="text-base font-semibold text-fg">What do you want to do?</h2>
      <p className="mt-1 max-w-[46ch] text-muted">
        Search across Azure and Power Platform commands. Bridge builds the form and shows the exact command before it runs.
      </p>
      <button
        type="button"
        onClick={() => setPaletteOpen(true)}
        className="mt-5 flex w-full max-w-md items-center gap-3 rounded-ctl border border-line-strong bg-raised px-3 py-2.5 text-left text-muted transition-colors hover:border-accent/60"
      >
        <MagnifyingGlass size={16} weight="regular" />
        <span className="flex-1">Search commands</span>
        <kbd className="rounded border border-line px-1.5 font-mono text-[11px] text-faint">Ctrl K</kbd>
      </button>
    </section>
  );
}
