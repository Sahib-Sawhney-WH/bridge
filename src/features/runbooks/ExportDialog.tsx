import { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery } from "@tanstack/react-query";
import { FloppyDisk } from "@phosphor-icons/react";
import { ipc } from "../../lib/ipc";
import type { ExportTarget } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { errorText } from "./store";

const TARGETS: { id: ExportTarget; label: string }[] = [
  { id: "powerShell", label: "PowerShell (.ps1)" },
  { id: "bash", label: "bash (.sh)" },
  { id: "gitHubActions", label: "GitHub Actions (.yml)" },
  { id: "azureDevOps", label: "Azure DevOps (.yml)" },
];

type Props = { slug: string; libraryId?: string; name: string; modified: number; open: boolean; onClose: () => void };

/** Picks a script target, previews what Rust builds, and saves it. The text is never built in TS. */
export function ExportDialog({ slug, libraryId, name, modified, open, onClose }: Props) {
  const [target, setTarget] = useState<ExportTarget>("powerShell");
  const [saved, setSaved] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSaved(null);
    setSaveError(null);
    return useBridge.getState().acquireModal();
  }, [open]);

  // A new target clears the old "Saved to" line.
  useEffect(() => {
    setSaved(null);
    setSaveError(null);
  }, [target]);

  const preview = useQuery({
    queryKey: ["runbookExport", libraryId ?? "", slug, target, modified],
    queryFn: () => (libraryId ? ipc.exportRunbook(slug, target, libraryId) : ipc.exportRunbook(slug, target)),
    enabled: open,
    retry: false,
    gcTime: 0,
  });

  const save = async () => {
    setSaving(true);
    setSaved(null);
    setSaveError(null);
    try {
      setSaved(libraryId ? await ipc.saveExport(slug, target, libraryId) : await ipc.saveExport(slug, target));
    } catch (e) {
      setSaveError(errorText(e, "Couldn't save the file."));
    } finally {
      setSaving(false);
    }
  };

  const warnings = preview.data?.warnings ?? [];
  const refusal = preview.isError ? errorText(preview.error, "This runbook can't be exported to that target.") : null;
  const ci = target === "gitHubActions" || target === "azureDevOps";

  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-scrim data-[state=open]:animate-[fade_120ms_ease-out]" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed top-[8vh] left-1/2 flex max-h-[84vh] w-[min(720px,calc(100vw-48px))] -translate-x-1/2 flex-col overflow-hidden rounded-pop border border-line-strong bg-raised text-[13px] shadow-pop data-[state=open]:animate-[palette-in_140ms_cubic-bezier(0.16,1,0.3,1)]"
        >
          <div className="border-b border-line px-4 py-3">
            <Dialog.Title className="text-[14px] font-medium text-fg">Export {name}</Dialog.Title>
            <p className="mt-1 text-[12px] text-muted">Pick where you want to run it. Nothing runs from here, and secret values are never written to the file.</p>
          </div>
          <div className="grid min-h-0 gap-3 overflow-y-auto p-4">
            <div role="radiogroup" aria-label="Export as" className="flex flex-wrap gap-2">
              {TARGETS.map((t) => (
                <label
                  key={t.id}
                  className={`flex cursor-pointer items-center gap-1.5 rounded-ctl border px-2.5 py-1 text-fg has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent ${
                    target === t.id ? "border-accent" : "border-line-strong"
                  }`}
                >
                  <input type="radio" name="export-target" disabled={saving} checked={target === t.id} onChange={() => setTarget(t.id)} className="accent-accent" />
                  {t.label}
                </label>
              ))}
            </div>
            <div aria-live="polite" className="grid gap-3 empty:hidden">
              {warnings.length > 0 && (
                <div className="text-[12px] text-warn">
                  <p className="font-medium">Check these values before running on Windows:</p>
                  <ul className="mt-1 grid list-disc gap-1 pl-5">
                    {warnings.map((w) => (
                      <li key={w}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
            {refusal && (
              <p role="alert" className="text-[12px] text-danger">
                {refusal}
              </p>
            )}
            {!refusal && (
              <pre aria-label="Script preview" tabIndex={0} className="max-h-[44vh] overflow-auto rounded-ctl border border-line bg-sunken p-3 font-mono text-[12px] leading-relaxed text-fg">
                {preview.data?.text ?? (preview.isPending ? "Building the preview…" : "")}
              </pre>
            )}
            {ci && !refusal && (
              <p className="text-[12px] text-muted">
                Values reach the script only through environment variables named RB_ plus the variable name in capitals. For a secret, add {target === "gitHubActions" ? "a repository secret" : "a secret pipeline variable"} with that name, for example RB_VALUE for a variable called value. A step that needs a missing secret stops before it runs.
              </p>
            )}
            {target === "bash" && !refusal && (
              <p className="text-[12px] text-muted">
                The script reads each variable from an environment variable named RB_ plus the variable name in capitals, for example RB_VALUE for a variable called value.
              </p>
            )}
            {target === "powerShell" && !refusal && (
              <p className="text-[12px] text-muted">
                The script takes variables as parameters. A secret comes from an environment variable named RB_ plus the variable name in capitals, for example RB_VALUE for a variable called value. If that isn't set, the script asks for it.
              </p>
            )}
            <p aria-live="polite" className="text-[12px] text-fg empty:hidden">
              {saved ? `Saved to ${saved}.` : ""}
            </p>
            {saveError && (
              <p role="alert" className="text-[12px] text-danger">
                {saveError}
              </p>
            )}
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">
            <Dialog.Close className="rounded-ctl px-3 py-1.5 text-muted hover:text-fg">Close</Dialog.Close>
            <button
              type="button"
              disabled={!preview.data || refusal !== null || saving}
              onClick={() => void save()}
              className="flex items-center gap-1.5 rounded-ctl bg-accent px-3.5 py-1.5 font-medium text-on-accent disabled:cursor-not-allowed disabled:opacity-45"
            >
              <FloppyDisk size={14} weight="regular" aria-hidden />
              Save…
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
