import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowsClockwise, FolderPlus, Sparkle, Trash } from "@phosphor-icons/react";
import { ipc } from "../../lib/ipc";
import type { AiKeySource, AiProvider, AiSettings, AzureAuthMode, LibraryInfo, Settings, Theme } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { applyTheme } from "../../lib/theme";
import { RUNBOOKS_KEY, useRunbook } from "../runbooks/store";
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

      <AiAssistSection
        settings={settings}
        onUpdated={(next) => {
          queryClient.setQueryData(SETTINGS_KEY, next);
        }}
      />

      <section aria-label="Audit log" className="flex items-center justify-between gap-3 border-t border-line pt-4">
        <div className="grid gap-0.5">
          <h3 className="text-[12px] font-medium text-muted">Audit log</h3>
          <span className="text-[12px] text-muted">Export filtered, redacted command history to CSV, JSON, or JSONL.</span>
        </div>
        <button
          type="button"
          onClick={() => useBridge.getState().openAuditExport()}
          className="shrink-0 rounded-ctl border border-line-strong px-3 py-1.5 text-fg hover:bg-bg"
        >
          Export audit log…
        </button>
      </section>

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
    if (busy || refreshingId === id) return;
    setBusy(true);
    setMessage(null);
    try {
      await ipc.removeRunbookLibrary(id);
      if (useRunbook.getState().open?.libraryId === id) {
        useRunbook.getState().closeRunbook();
      }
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
                  disabled={busy || refreshingId === lib.id}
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
              autoFocus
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

const DEFAULT_AI: AiSettings = {
  enabled: false,
  provider: "azureOpenAi",
  endpoint: null,
  model: null,
  deployment: null,
  apiVersion: null,
  azureAuth: "entraId",
};

const ENDPOINT_PLACEHOLDERS: Record<AiProvider, string> = {
  azureOpenAi: "https://my-resource.openai.azure.com",
  local: "http://localhost:11434/v1",
  openaiCompatible: "https://api.openai.com/v1",
};

function AiAssistSection({ settings, onUpdated }: { settings: Settings; onUpdated: (next: Settings) => void }) {
  const queryClient = useQueryClient();
  const ids = useId();
  const initial = settings.ai ?? DEFAULT_AI;
  const lockedOff = settings.aiLockedOff ?? settings.policy?.aiLockedOff ?? false;
  const allowedEndpoints = settings.aiAllowedEndpoints ?? [];
  const [enabled, setEnabled] = useState(lockedOff ? false : initial.enabled);
  const [provider, setProvider] = useState<AiProvider>(initial.provider);
  const [endpoint, setEndpoint] = useState(initial.endpoint ?? "");
  const [model, setModel] = useState(initial.model ?? "");
  const [deployment, setDeployment] = useState(initial.deployment ?? "");
  const [apiVersion, setApiVersion] = useState(initial.apiVersion ?? "");
  const [azureAuth, setAzureAuth] = useState<AzureAuthMode>(initial.azureAuth ?? "entraId");
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [keySource, setKeySource] = useState<AiKeySource>(settings.aiKeySource ?? (settings.aiHasApiKey ? "keychain" : "none"));
  const [savedKeychainInSession, setSavedKeychainInSession] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [keyBusy, setKeyBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const opSeq = useRef(0);

  const needsApiKey = provider === "openaiCompatible" || (provider === "azureOpenAi" && azureAuth === "apiKey");

  const syncFromSaved = (next: Settings) => {
    const saved = next.ai ?? DEFAULT_AI;
    setEnabled(next.aiLockedOff ? false : saved.enabled);
    setProvider(saved.provider);
    setEndpoint(saved.endpoint ?? "");
    setModel(saved.model ?? "");
    setDeployment(saved.deployment ?? "");
    setApiVersion(saved.apiVersion ?? "");
    setAzureAuth(saved.azureAuth ?? "entraId");
    if (next.aiKeySource) setKeySource(next.aiKeySource);
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (lockedOff || saving || testing) return;
    const seq = ++opSeq.current;
    setSaving(true);
    setMessage(null);
    try {
      const next = await ipc.setSettings({
        ai: {
          enabled,
          provider,
          endpoint,
          model,
          deployment,
          apiVersion,
          azureAuth,
        },
      });
      if (seq !== opSeq.current) return;
      syncFromSaved(next);
      onUpdated(next);
      setMessage({ error: false, text: next.ai?.enabled ? "AI assist settings saved." : "AI assist turned off." });
    } catch (err) {
      if (seq !== opSeq.current) return;
      setMessage({ error: true, text: errorText(err, "Couldn't save AI assist settings.") });
    } finally {
      if (seq === opSeq.current) setSaving(false);
    }
  };

  const toggleEnabled = async (nextEnabled: boolean) => {
    if (lockedOff || saving || testing) return;
    const prev = enabled;
    setEnabled(nextEnabled);
    setMessage(null);
    if (!nextEnabled && (settings.ai?.enabled ?? false)) {
      const seq = ++opSeq.current;
      setSaving(true);
      try {
        const next = await ipc.setSettings({ ai: { enabled: false } });
        if (seq !== opSeq.current) return;
        syncFromSaved(next);
        onUpdated(next);
        setMessage({ error: false, text: "AI assist turned off." });
      } catch (err) {
        if (seq !== opSeq.current) return;
        setEnabled(prev);
        setMessage({ error: true, text: errorText(err, "Couldn't turn AI assist off.") });
      } finally {
        if (seq === opSeq.current) setSaving(false);
      }
    }
  };

  const saveKey = async () => {
    if (keyBusy || !apiKeyDraft.trim()) return;
    setKeyBusy(true);
    setMessage(null);
    try {
      const status = await ipc.aiSetApiKey(apiKeyDraft);
      setApiKeyDraft("");
      setKeySource(status.source);
      setSavedKeychainInSession(true);
      void queryClient.invalidateQueries({ queryKey: SETTINGS_KEY });
      setMessage({
        error: false,
        text:
          status.source === "env"
            ? "API key saved in your OS credential store (BRIDGE_AI_API_KEY currently takes precedence)."
            : "API key saved in your OS credential store.",
      });
    } catch (err) {
      setMessage({ error: true, text: errorText(err, "Couldn't save the API key.") });
    } finally {
      setKeyBusy(false);
    }
  };

  const clearKey = async () => {
    if (keyBusy) return;
    setKeyBusy(true);
    setMessage(null);
    try {
      const status = await ipc.aiClearApiKey();
      setKeySource(status.source);
      setSavedKeychainInSession(false);
      void queryClient.invalidateQueries({ queryKey: SETTINGS_KEY });
      setMessage({
        error: false,
        text: status.source === "env" ? "Removed saved key (BRIDGE_AI_API_KEY env var is still set)." : "API key removed.",
      });
    } catch (err) {
      setMessage({ error: true, text: errorText(err, "Couldn't remove the API key.") });
    } finally {
      setKeyBusy(false);
    }
  };

  const testConnection = async () => {
    if (lockedOff || testing || saving) return;
    const seq = ++opSeq.current;
    setTesting(true);
    setMessage(null);
    try {
      // Test the draft candidate without persisting `enabled: true` until the user saves.
      const res = await ipc.aiTestConnection({
        enabled: true,
        provider,
        endpoint: endpoint.trim() || null,
        model: model.trim() || null,
        deployment: deployment.trim() || null,
        apiVersion: apiVersion.trim() || null,
        azureAuth,
      });
      if (seq !== opSeq.current) return;
      setMessage({ error: !res.ok, text: res.message });
    } catch (err) {
      if (seq !== opSeq.current) return;
      setMessage({ error: true, text: errorText(err, "Connection test failed.") });
    } finally {
      if (seq === opSeq.current) setTesting(false);
    }
  };

  const onProviderChange = (nextProvider: AiProvider) => {
    const trimmed = endpoint.trim();
    if (
      (nextProvider === "local" && /^https:/i.test(trimmed)) ||
      (nextProvider !== "local" && /^http:/i.test(trimmed))
    ) {
      setEndpoint("");
    }
    setProvider(nextProvider);
    setMessage(null);
  };

  return (
    <section aria-label="AI assist" className="grid gap-3 border-t border-line pt-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Sparkle size={14} weight="regular" aria-hidden className="text-muted" />
          <h3 className="text-[12px] font-medium text-muted">AI assist (optional)</h3>
        </div>
        {lockedOff && (
          <span className="rounded-ctl border border-line-strong px-1.5 py-0.5 text-[11px] text-faint">Policy locked</span>
        )}
      </div>

      {lockedOff ? (
        <p className="text-[12px] text-muted">AI assist is disabled by your organization's policy.</p>
      ) : (
        <form onSubmit={(e) => void save(e)} className="grid gap-3">
          {allowedEndpoints.length > 0 && (
            <p className="text-[12px] text-muted">
              Organization policy restricts AI endpoints to: <span className="font-mono text-fg">{allowedEndpoints.join(", ")}</span>
            </p>
          )}

          <label className="flex w-fit items-center gap-2 text-[13px] text-fg">
            <input
              type="checkbox"
              disabled={saving || testing}
              checked={enabled}
              onChange={(e) => void toggleEnabled(e.target.checked)}
              className="accent-accent"
            />
            Enable AI assist in Command Palette
          </label>

          {enabled && (
            <div className="grid gap-2.5 rounded-ctl border border-line bg-bg p-3">
              <div className="grid gap-1">
                <label htmlFor={`${ids}-ai-provider`} className="text-[12px] text-muted">
                  Provider
                </label>
                <select
                  id={`${ids}-ai-provider`}
                  value={provider}
                  disabled={saving || testing}
                  onChange={(e) => onProviderChange(e.target.value as AiProvider)}
                  className="rounded-ctl border border-line-strong bg-raised px-2 py-1 text-fg disabled:opacity-45"
                >
                  <option value="azureOpenAi">Azure OpenAI / Microsoft Foundry</option>
                  <option value="local">Local (Ollama / Foundry Local)</option>
                  <option value="openaiCompatible">OpenAI-compatible (HTTPS)</option>
                </select>
              </div>

              <div className="grid gap-1">
                <label htmlFor={`${ids}-ai-endpoint`} className="text-[12px] text-muted">
                  Endpoint
                </label>
                <input
                  id={`${ids}-ai-endpoint`}
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={saving || testing}
                  value={endpoint}
                  onChange={(e) => setEndpoint(e.target.value)}
                  placeholder={ENDPOINT_PLACEHOLDERS[provider]}
                  className="rounded-ctl border border-line-strong bg-raised px-2 py-1 font-mono text-[12px] text-fg placeholder:text-faint disabled:opacity-45"
                />
                {provider === "local" && (
                  <p className="text-[11px] text-faint">Loopback only (localhost, 127.0.0.1, or [::1]). Works 100% offline.</p>
                )}
              </div>

              {provider === "azureOpenAi" ? (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="grid gap-1">
                      <label htmlFor={`${ids}-ai-deployment`} className="text-[12px] text-muted">
                        Deployment name
                      </label>
                      <input
                        id={`${ids}-ai-deployment`}
                        type="text"
                        autoComplete="off"
                        value={deployment}
                        onChange={(e) => setDeployment(e.target.value)}
                        placeholder="gpt-4o"
                        className="rounded-ctl border border-line-strong bg-raised px-2 py-1 font-mono text-[12px] text-fg placeholder:text-faint"
                      />
                    </div>
                    <div className="grid gap-1">
                      <label htmlFor={`${ids}-ai-version`} className="text-[12px] text-muted">
                        API version
                      </label>
                      <input
                        id={`${ids}-ai-version`}
                        type="text"
                        autoComplete="off"
                        value={apiVersion}
                        onChange={(e) => setApiVersion(e.target.value)}
                        placeholder="2024-10-21"
                        className="rounded-ctl border border-line-strong bg-raised px-2 py-1 font-mono text-[12px] text-fg placeholder:text-faint"
                      />
                    </div>
                  </div>
                  <div className="grid gap-1">
                    <label htmlFor={`${ids}-ai-az-auth`} className="text-[12px] text-muted">
                      Authentication
                    </label>
                    <select
                      id={`${ids}-ai-az-auth`}
                      value={azureAuth}
                      onChange={(e) => setAzureAuth(e.target.value as AzureAuthMode)}
                      className="rounded-ctl border border-line-strong bg-raised px-2 py-1 text-fg"
                    >
                      <option value="entraId">Entra ID via az CLI (no stored key)</option>
                      <option value="apiKey">API key</option>
                    </select>
                  </div>
                </>
              ) : (
                <div className="grid gap-1">
                  <label htmlFor={`${ids}-ai-model`} className="text-[12px] text-muted">
                    Model
                  </label>
                  <input
                    id={`${ids}-ai-model`}
                    type="text"
                    autoComplete="off"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder={provider === "local" ? "qwen2.5-coder" : "gpt-4o-mini"}
                    className="rounded-ctl border border-line-strong bg-raised px-2 py-1 font-mono text-[12px] text-fg placeholder:text-faint"
                  />
                </div>
              )}

              {needsApiKey && (
                <div className="grid gap-1.5 border-t border-line pt-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor={`${ids}-ai-key`} className="text-[12px] text-muted">
                      API key
                    </label>
                    <span className="text-[11px] text-faint">
                      {keySource === "env"
                        ? "Using BRIDGE_AI_API_KEY env var"
                        : keySource === "keychain"
                          ? "Saved in OS credential store"
                          : "Not set"}
                    </span>
                  </div>
                  <div className="flex gap-2">
                    <input
                      id={`${ids}-ai-key`}
                      type="password"
                      autoComplete="off"
                      value={apiKeyDraft}
                      onChange={(e) => setApiKeyDraft(e.target.value)}
                      placeholder="Stored only in your OS credential store"
                      className="min-w-0 flex-1 rounded-ctl border border-line-strong bg-raised px-2 py-1 font-mono text-[12px] text-fg placeholder:text-faint"
                    />
                    <button
                      type="button"
                      disabled={keyBusy || !apiKeyDraft.trim()}
                      onClick={() => void saveKey()}
                      className="shrink-0 rounded-ctl border border-line-strong px-2.5 py-1 text-[12px] text-fg hover:bg-raised disabled:opacity-45"
                    >
                      Save key
                    </button>
                    {(keySource === "keychain" || savedKeychainInSession) && (
                      <button
                        type="button"
                        disabled={keyBusy}
                        onClick={() => void clearKey()}
                        className="shrink-0 rounded-ctl border border-line-strong px-2 py-1 text-[12px] text-muted hover:bg-raised hover:text-danger disabled:opacity-45"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={testing || saving || !endpoint.trim()}
                  onClick={() => void testConnection()}
                  className="rounded-ctl border border-line-strong px-3 py-1 text-[12px] text-fg hover:bg-raised disabled:opacity-45"
                >
                  {testing ? "Testing…" : "Test connection"}
                </button>
                <button
                  type="submit"
                  disabled={saving || testing}
                  className="rounded-ctl bg-accent px-3 py-1 text-[12px] font-medium text-on-accent disabled:opacity-45"
                >
                  {saving ? "Saving…" : "Save AI settings"}
                </button>
              </div>
            </div>
          )}

          <p className="text-[11px] text-faint">
            Off by default. Only your question and up to 20 matching CLI command schemas are sent — never secrets, history, or terminal output. Suggestions only pre-fill the form and never run automatically.
          </p>
        </form>
      )}

      <p aria-live="polite" className={`text-[12px] empty:hidden ${message?.error ? "text-danger" : "text-muted"}`}>
        {message?.text ?? ""}
      </p>
    </section>
  );
}
