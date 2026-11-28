import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowsClockwise, FolderPlus, Trash } from "@phosphor-icons/react";
import { ipc } from "../../lib/ipc";
import type { LibraryInfo, Settings, Theme } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { applyTheme } from "../../lib/theme";
import { RUNBOOKS_KEY } from "../runbooks/store";
import { errorText, SETTINGS_KEY, UPDATE_KEY } from "./keys";

const THEMES: { id: Theme; label: string }[] = [
  { id: "system", label: "System" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

/** Theme and update address. Mounted once in App, opened with Ctrl+, the gear button or the palette. */
export function SettingsDialog() {
  const open = useBridge((s) => s.settingsOpen);
  const setOpen = useBridge((s) => s.setSettingsOpen);

  // Radix doesn't call onOpenChange on a programmatic open, so the guard follows `open` itself.
  useEffect(() => (open ? useBridge.getState().acquireModal() : undefined), [open]);

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-scrim data-[state=open]:animate-[fade_120ms_ease-out]" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed top-[8vh] left-1/2 flex max-h-[84vh] w-[min(540px,calc(100vw-48px))] -translate-x-1/2 flex-col overflow-hidden rounded-pop border border-line-strong bg-raised text-[13px] shadow-pop data-[state=open]:animate-[palette-in_140ms_cubic-bezier(0.16,1,0.3,1)]"
        >
          <div className="border-b border-line px-4 py-3">
            <Dialog.Title className="text-[14px] font-medium text-fg">Settings</Dialog.Title>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">{open && <Body />}</div>
          <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">
            <Dialog.Close className="rounded-ctl px-3 py-1.5 text-muted hover:text-fg">Close</Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Body() {
  // Re-read on every open: a Group Policy change made while Bridge runs must show as locked.
  // The form waits for that read, because it copies the address into its draft once.
  const settings = useQuery({ queryKey: SETTINGS_KEY, queryFn: ipc.getSettings, staleTime: 0 });
  if (settings.isError) {
    return <p className="p-4 text-[12px] text-danger">{errorText(settings.error, "Couldn't read your settings.")}</p>;
  }
  if (!settings.data || !settings.isFetchedAfterMount) return <div className="m-4 h-24 rounded-ctl bg-bg" aria-label="Loading settings" />;
  return <Form settings={settings.data} />;
}

function Form({ settings }: { settings: Settings }) {
  const queryClient = useQueryClient();
  const ids = useId();
  const [theme, setTheme] = useState<Theme>(settings.theme);
  const [themeError, setThemeError] = useState<string | null>(null);
  const [shell, setShell] = useState(settings.defaultShell ?? "");
  const [shellMessage, setShellMessage] = useState<{ error: boolean; text: string } | null>(null);
  const [draft, setDraft] = useState(settings.updateUrl ?? "");
  const [saving, setSaving] = useState(false);
  const [urlMessage, setUrlMessage] = useState<{ error: boolean; text: string } | null>(null);
  const themeSeq = useRef(0);
  const shellSeq = useRef(0);
  const urlDisabled = settings.updateUrlLocked || !settings.canUpdate;
  const knownShell = shell === "" || settings.availableShells.some((s) => s.id === shell);

  const pickTheme = async (next: Theme) => {
    const seq = ++themeSeq.current;
    const previous = theme;
    setTheme(next);
    setThemeError(null);
    try {
      // Only the theme: an address under policy must never be sent.
      const result = await ipc.setSettings({ theme: next });
      if (seq !== themeSeq.current) return;
      queryClient.setQueryData(SETTINGS_KEY, result);
      applyTheme(result.theme);
    } catch (e) {
      if (seq !== themeSeq.current) return;
      setTheme(previous);
      setThemeError(errorText(e, "Couldn't save the theme. Try again."));
    }
  };

  const pickShell = async (next: string) => {
    const seq = ++shellSeq.current;
    const previous = shell;
    setShell(next);
    setShellMessage(null);
    try {
      // Only defaultShell: an update address under policy must never be sent.
      const result = await ipc.setSettings({ defaultShell: next });
      if (seq !== shellSeq.current) return;
      queryClient.setQueryData(SETTINGS_KEY, result);
      useBridge.getState().setShellLabel(result.activeShellLabel);
      setShellMessage({ error: false, text: `Saved. The terminal is restarting with ${result.activeShellLabel}.` });
    } catch (e) {
      if (seq !== shellSeq.current) return;
      setShell(previous);
      setShellMessage({ error: true, text: errorText(e, "Couldn't save the default shell. Try again.") });
    }
  };

  const saveUrl = async (e: FormEvent) => {
    e.preventDefault();
    if (urlDisabled || saving) return;
    setSaving(true);
    setUrlMessage(null);
    try {
      const result = await ipc.setSettings({ updateUrl: draft });
      queryClient.setQueryData(SETTINGS_KEY, result);
      setDraft(result.updateUrl ?? "");
      setUrlMessage({ error: false, text: result.updateUrl ? "Saved. Bridge checks this address for updates." : "Saved. Bridge won't check for updates." });
      // A cleared or changed address drops any update found earlier.
      void queryClient.invalidateQueries({ queryKey: UPDATE_KEY });
    } catch (err) {
      setUrlMessage({ error: true, text: errorText(err, "Couldn't save the address. Try again.") });
    } finally {
      setSaving(false);
    }
  };

  const [checking, setChecking] = useState(false);
  const checkNow = async () => {
    if (checking) return;
    setChecking(true);
    setUrlMessage(null);
    try {
      const found = await ipc.checkForUpdates();
      queryClient.setQueryData(UPDATE_KEY, found);
      setUrlMessage({ error: false, text: found ? `Bridge ${found.version} is available. Install it from the bar at the top.` : "No update found." });
    } catch (err) {
      setUrlMessage({ error: true, text: errorText(err, "Couldn't check for updates. Try again later.") });
    } finally {
      setChecking(false);
    }
  };

  const noteId = `${ids}-note`;
  return (
    <div className="grid gap-5 p-4">
      <fieldset className="grid gap-2">
        <legend className="mb-2 text-[12px] text-muted">Theme</legend>
        <div className="flex flex-wrap gap-2">
          {THEMES.map((t) => (
            <label
              key={t.id}
              className={`flex cursor-pointer items-center gap-1.5 rounded-ctl border px-2.5 py-1 text-fg has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent ${
                theme === t.id ? "border-accent" : "border-line-strong"
              }`}
            >
              <input
                type="radio"
                name={`${ids}-theme`}
                checked={theme === t.id}
                onChange={() => void pickTheme(t.id)}
                className="accent-accent"
              />
              {t.label}
            </label>
          ))}
        </div>
        <p aria-live="polite" className="text-[12px] text-danger empty:hidden">
          {themeError ?? ""}
        </p>
      </fieldset>

      <div className="grid gap-2">
        <label htmlFor={`${ids}-shell`} className="text-[12px] text-muted">
          Default shell
        </label>
        <select
          id={`${ids}-shell`}
          value={shell}
          onChange={(e) => void pickShell(e.target.value)}
          aria-describedby={`${ids}-shell-note`}
          className="rounded-ctl border border-line-strong bg-bg px-2 py-1.5 text-[13px] text-fg focus:border-accent"
        >
          <option value="">Automatic (system default)</option>
          {!knownShell && <option value={shell}>{shell} (not installed)</option>}
          {settings.availableShells.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
        <p id={`${ids}-shell-note`} className="text-[12px] text-muted">
          Applies to the built-in terminal. Changing it restarts the shell.
        </p>
        <p aria-live="polite" className={`text-[12px] empty:hidden ${shellMessage?.error ? "text-danger" : "text-muted"}`}>
          {shellMessage?.text ?? ""}
        </p>
      </div>

      <form onSubmit={(e) => void saveUrl(e)} className="grid gap-2">
        <label htmlFor={`${ids}-url`} className="text-[12px] text-muted">
          Check for updates from
        </label>
        <div className="flex gap-2">
          <input
            id={`${ids}-url`}
            // Text, not url: the backend's plain message explains a bad address, not a browser bubble.
            type="text"
            inputMode="url"
            spellCheck={false}
            value={draft}
            disabled={urlDisabled}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="https://updates.example.com/bridge.json"
            aria-describedby={noteId}
            className="min-w-0 flex-1 rounded-ctl border border-line-strong bg-bg px-2 py-1 font-mono text-[12px] text-fg placeholder:text-faint focus:border-accent disabled:cursor-not-allowed disabled:bg-raised disabled:text-muted"
          />
          <button
            type="submit"
            disabled={urlDisabled || saving}
            className="rounded-ctl bg-accent px-3.5 py-1.5 font-medium text-on-accent disabled:cursor-not-allowed disabled:opacity-45"
          >
            Save
          </button>
          {settings.canUpdate && settings.updateUrl && (
            <button
              type="button"
              disabled={checking}
              onClick={() => void checkNow()}
              className="rounded-ctl border border-line-strong px-3 py-1.5 text-fg hover:bg-bg disabled:cursor-not-allowed disabled:opacity-45"
            >
              Check now
            </button>
          )}
        </div>
        <div id={noteId} className="grid gap-1 text-[12px] text-muted">
          {settings.updateUrlLocked && <p>Set by your organization's policy.</p>}
          {!settings.canUpdate && <p>This build can't install updates.</p>}
          {!urlDisabled && <p>Leave it empty to never check. Bridge makes no network calls of its own without it.</p>}
        </div>
        <p aria-live="polite" className={`text-[12px] empty:hidden ${urlMessage?.error ? "text-danger" : "text-muted"}`}>
          {urlMessage?.text ?? ""}
        </p>
      </form>

      <RunbookLibrariesSection />

      <div className="flex items-center justify-between gap-3 border-t border-line pt-4">
        <div className="grid gap-0.5">
          <span className="text-[12px] font-medium text-muted">Audit log</span>
          <span className="text-[12px] text-muted">Export filtered, redacted command history to CSV, JSON, or JSONL.</span>
        </div>
        <button
          type="button"
          onClick={() => useBridge.getState().openAuditExport()}
          className="shrink-0 rounded-ctl border border-line-strong px-3 py-1.5 text-fg hover:bg-bg"
        >
          Export audit log…
        </button>
      </div>

      {settings.policy?.active && (
        <section aria-label="Organization policy" className="grid gap-1.5 border-t border-line pt-4">
          <h3 className="text-[12px] font-medium text-muted">Organization policy</h3>
          {settings.policy.corrupt ? (
            <p role="alert" className="text-[12px] text-danger">
              Your organization's policy file couldn't be read. Commands are blocked until it is fixed. Contact your administrator.
            </p>
          ) : (
            <ul className="grid gap-1 text-[12px] text-muted">
              {settings.policy.blockedCount > 0 && (
                <li>
                  {settings.policy.blockedCount} blocked command {settings.policy.blockedCount === 1 ? "rule" : "rules"}
                </li>
              )}
              {settings.policy.confirmCount > 0 && (
                <li>
                  {settings.policy.confirmCount} typed-confirmation {settings.policy.confirmCount === 1 ? "rule" : "rules"}
                </li>
              )}
              {settings.policy.productionRuleCount > 0 && (
                <li>
                  {settings.policy.productionRuleCount} automatic production {settings.policy.productionRuleCount === 1 ? "rule" : "rules"}
                </li>
              )}
              {settings.policy.aiLockedOff && <li>AI assist disabled by policy</li>}
              {settings.policy.allowedAiEndpointsCount > 0 && (
                <li>
                  AI assist restricted to {settings.policy.allowedAiEndpointsCount} approved{" "}
                  {settings.policy.allowedAiEndpointsCount === 1 ? "endpoint" : "endpoints"}
                </li>
              )}
              {settings.policy.runbookLibraryCount > 0 && (
                <li>
                  {settings.policy.runbookLibraryCount} managed runbook {settings.policy.runbookLibraryCount === 1 ? "library" : "libraries"}
                </li>
              )}
              {settings.policy.blockedCount === 0 &&
                settings.policy.confirmCount === 0 &&
                settings.policy.productionRuleCount === 0 &&
                !settings.policy.aiLockedOff &&
                settings.policy.allowedAiEndpointsCount === 0 &&
                settings.policy.runbookLibraryCount === 0 && <li>Active (update policy configured)</li>}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

const LIBRARIES_KEY = ["runbookLibraries"] as const;

function RunbookLibrariesSection() {
  const queryClient = useQueryClient();
  const ids = useId();
  const libraries = useQuery<LibraryInfo[]>({
    queryKey: LIBRARIES_KEY,
    queryFn: () => (ipc.listRunbookLibraries ? ipc.listRunbookLibraries() : Promise.resolve([])),
    staleTime: 0,
  });
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [readOnly, setReadOnly] = useState(true);
  const [busy, setBusy] = useState(false);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: LIBRARIES_KEY });
    void queryClient.invalidateQueries({ queryKey: RUNBOOKS_KEY });
  };

  const browse = async () => {
    setMessage(null);
    try {
      const picked = await ipc.pickRunbookLibraryFolder();
      if (!picked) return;
      setPath(picked);
      if (!name.trim()) {
        const base = picked.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
        if (base) setName(base);
      }
    } catch (e) {
      setMessage({ error: true, text: errorText(e, "Couldn't pick a folder.") });
    }
  };

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await ipc.addRunbookLibrary(name, path, readOnly);
      setName("");
      setPath("");
      setReadOnly(true);
      setAdding(false);
      invalidate();
      setMessage({ error: false, text: "Library added." });
    } catch (err) {
      setMessage({ error: true, text: errorText(err, "Couldn't add that library.") });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await ipc.removeRunbookLibrary(id);
      invalidate();
    } catch (err) {
      setMessage({ error: true, text: errorText(err, "Couldn't remove that library.") });
    } finally {
      setBusy(false);
    }
  };

  const refresh = async (lib: LibraryInfo) => {
    if (refreshingId) return;
    setRefreshingId(lib.id);
    setMessage(null);
    try {
      const result = await ipc.refreshRunbookLibrary(lib.id);
      invalidate();
      setMessage({ error: false, text: `${lib.name}: ${result}` });
    } catch (err) {
      setMessage({ error: true, text: errorText(err, `Couldn't refresh ${lib.name}.`) });
    } finally {
      setRefreshingId(null);
    }
  };

  const list = libraries.data ?? [];

  return (
    <section aria-label="Runbook libraries" className="grid gap-2.5 border-t border-line pt-4">
      <div className="flex items-center justify-between gap-2">
        <div className="grid gap-0.5">
          <h3 className="text-[12px] font-medium text-muted">Runbook libraries</h3>
          <span className="text-[12px] text-muted">Mount shared or Git-synced folders alongside your personal runbooks.</span>
        </div>
        {!adding && (
          <button
            type="button"
            onClick={() => {
              setAdding(true);
              setMessage(null);
            }}
            className="flex shrink-0 items-center gap-1.5 rounded-ctl border border-line-strong px-2.5 py-1.5 text-fg hover:bg-bg"
          >
            <FolderPlus size={14} weight="regular" aria-hidden />
            Add folder…
          </button>
        )}
      </div>

      {list.length > 0 && (
        <ul className="grid gap-1.5">
          {list.map((lib) => (
            <li key={lib.id} className="flex items-center gap-2 rounded-ctl border border-line bg-bg px-2.5 py-2">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-fg">{lib.name}</span>
                  {lib.source === "policy" && (
                    <span className="rounded-ctl border border-line-strong px-1.5 text-[11px] text-muted">Organization</span>
                  )}
                  {lib.readOnly && (
                    <span className="rounded-ctl border border-line-strong px-1.5 text-[11px] text-faint">Read-only</span>
                  )}
                  {lib.gitBranch && (
                    <span className="font-mono text-[11px] text-faint">{lib.gitBranch}</span>
                  )}
                  {lib.missing && <span className="text-[11px] text-warn">Folder missing</span>}
                </div>
                <p className="truncate font-mono text-[11px] text-muted" title={lib.path}>
                  {lib.path}
                </p>
              </div>
              {lib.isGitRepo && (
                <button
                  type="button"
                  disabled={refreshingId !== null}
                  aria-label={`Refresh ${lib.name}`}
                  title="Run git pull --ff-only"
                  onClick={() => void refresh(lib)}
                  className="flex shrink-0 items-center gap-1 rounded-ctl border border-line-strong px-2 py-1 text-[12px] text-fg hover:bg-raised disabled:opacity-45"
                >
                  <ArrowsClockwise size={12} weight="regular" aria-hidden />
                  {refreshingId === lib.id ? "Refreshing…" : "Refresh"}
                </button>
              )}
              {lib.source === "user" && (
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`Remove ${lib.name}`}
                  onClick={() => void remove(lib.id)}
                  className="shrink-0 rounded-ctl p-1 text-faint hover:bg-raised hover:text-danger disabled:opacity-45"
                >
                  <Trash size={14} weight="regular" aria-hidden />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {adding && (
        <form onSubmit={(e) => void add(e)} className="grid gap-2.5 rounded-ctl border border-line-strong bg-bg p-3">
          <div className="grid gap-1">
            <label htmlFor={`${ids}-lib-name`} className="text-[12px] text-muted">
              Library name
            </label>
            <input
              id={`${ids}-lib-name`}
              type="text"
              autoComplete="off"
              maxLength={80}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Team Ops"
              className="rounded-ctl border border-line-strong bg-raised px-2 py-1 text-fg placeholder:text-faint"
            />
          </div>
          <div className="grid gap-1">
            <label htmlFor={`${ids}-lib-path`} className="text-[12px] text-muted">
              Folder path
            </label>
            <div className="flex gap-2">
              <input
                id={`${ids}-lib-path`}
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={path}
                onChange={(e) => setPath(e.target.value)}
                placeholder="C:\Repos\team-runbooks"
                className="min-w-0 flex-1 rounded-ctl border border-line-strong bg-raised px-2 py-1 font-mono text-[12px] text-fg placeholder:text-faint"
              />
              <button
                type="button"
                onClick={() => void browse()}
                className="shrink-0 rounded-ctl border border-line-strong px-2.5 py-1 text-[12px] text-fg hover:bg-raised"
              >
                Browse…
              </button>
            </div>
          </div>
          <label className="flex w-fit items-center gap-2 text-[12px] text-fg">
            <input type="checkbox" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} className="accent-accent" />
            Read-only (copy to Personal to edit)
          </label>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setAdding(false);
                setMessage(null);
              }}
              className="rounded-ctl px-2.5 py-1 text-[12px] text-muted hover:text-fg"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy || !name.trim() || !path.trim()}
              className="rounded-ctl bg-accent px-3 py-1 text-[12px] font-medium text-on-accent disabled:opacity-45"
            >
              Add library
            </button>
          </div>
        </form>
      )}

      <p aria-live="polite" className={`text-[12px] empty:hidden ${message?.error ? "text-danger" : "text-muted"}`}>
        {message?.text ?? ""}
      </p>
    </section>
  );
}
