import { useEffect, useState, type RefObject } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ipc } from "../../lib/ipc";
import type { Context, EnvironmentType } from "../../lib/schema";
import { useBridge } from "../../lib/store";

const DEFAULT_ID = "default";

/** Everything that depends on which context is active. */
export function refreshContexts(queryClient: QueryClient) {
  for (const key of ["contexts", "activeContext", "context", "subscriptions", "pacProfiles", "kubeContexts"]) {
    void queryClient.invalidateQueries({ queryKey: [key] });
  }
}

type Props = {
  mode: "new" | "edit";
  context?: Context;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Gets focus when the dialog closes. It opens from a menu item that's gone by then. */
  returnFocusTo: RefObject<HTMLElement>;
};

export function ContextDialog({ mode, context, open, onOpenChange, returnFocusTo }: Props) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-scrim data-[state=open]:animate-[fade_120ms_ease-out]" />
        <Dialog.Content
          aria-describedby={undefined}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            returnFocusTo.current?.focus();
          }}
          className="fixed top-[16vh] left-1/2 w-[min(440px,calc(100vw-48px))] -translate-x-1/2 overflow-hidden rounded-pop border border-line-strong bg-raised text-[13px] shadow-pop data-[state=open]:animate-[palette-in_140ms_cubic-bezier(0.16,1,0.3,1)]"
        >
          <ContextForm mode={mode} context={context} close={() => onOpenChange(false)} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

const inputClass = "rounded-ctl border border-line-strong bg-bg px-2 py-1 text-[13px] text-fg focus:border-accent";
const labelClass = "grid gap-1 text-[12px] text-faint";

function ContextForm({ mode, context, close }: { mode: "new" | "edit"; context?: Context; close: () => void }) {
  const queryClient = useQueryClient();
  const editing = mode === "edit" && context !== undefined;
  const [name, setName] = useState(editing ? context.name : "");
  const [production, setProduction] = useState(editing ? context.production : false);
  const [pacProfile, setPacProfile] = useState(editing ? context.pacProfile ?? "" : "");
  const [environment, setEnvironment] = useState(editing ? context.pacEnvironment ?? "" : "");
  const [envType, setEnvType] = useState<EnvironmentType | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const profiles = useQuery({ queryKey: ["pacProfiles"], queryFn: ipc.listPacProfiles, enabled: editing });

  // Look up the environment's type once typing pauses. Only a "production" answer shows the hint.
  const env = environment.trim();
  useEffect(() => {
    setEnvType(null);
    if (!editing || production || !env) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      ipc.environmentType(env).then(
        (t) => !cancelled && setEnvType(t),
        () => !cancelled && setEnvType(null),
      );
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [editing, production, env]);

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
      refreshContexts(queryClient);
      close();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    act(() =>
      editing
        ? ipc.updateContext(context.id, { name: name.trim(), production, pacProfile, pacEnvironment: env })
        : ipc.createContext(name.trim(), production),
    );

  const named = (profiles.data ?? []).filter((p) => p.name);
  const knownProfile = pacProfile === "" || named.some((p) => p.name === pacProfile);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim() && !busy) void save();
      }}
    >
      <div className="border-b border-line px-4 py-3">
        <Dialog.Title className="text-[14px] font-medium text-fg">{editing ? `Edit '${context.name}'` : "New context"}</Dialog.Title>
      </div>
      <div className="grid gap-3 p-4">
        <label className={labelClass}>
          <span>Name</span>
          <input autoFocus required value={name} onChange={(e) => setName(e.target.value)} className={inputClass} />
        </label>
        <label className="flex items-start gap-2">
          <input type="checkbox" checked={production} onChange={(e) => setProduction(e.target.checked)} className="mt-0.5 accent-accent" />
          <span className="grid gap-0.5">
            <span className="text-fg">Production</span>
            <span className="text-[12px] text-faint">High-risk commands will ask you to type the resource name.</span>
          </span>
        </label>
        {editing && (
          <>
            <label className={labelClass}>
              <span>pac profile <code className="font-mono">pac auth select</code></span>
              <select value={pacProfile} onChange={(e) => setPacProfile(e.target.value)} className={inputClass}>
                <option value="">None</option>
                {!knownProfile && <option value={pacProfile}>{pacProfile}</option>}
                {named.map((p) => (
                  <option key={p.index} value={p.name ?? ""}>
                    {p.name} ({p.user})
                  </option>
                ))}
              </select>
              {profiles.isError && (
                <span role="alert" className="text-danger">
                  Couldn't load your profiles: {String(profiles.error)}
                </span>
              )}
            </label>
            <label className={labelClass}>
              <span>Environment <code className="font-mono">--environment</code></span>
              <input
                value={environment}
                onChange={(e) => setEnvironment(e.target.value)}
                placeholder="https://contoso.crm.dynamics.com"
                className={inputClass}
              />
            </label>
            {envType === "production" && !production && (
              <p role="status" className="rounded-ctl bg-sunken px-2.5 py-2 text-[12px] text-muted">
                This environment is a Production type. Mark this context as production?{" "}
                <button type="button" onClick={() => setProduction(true)} className="font-medium text-accent-fg hover:underline">
                  Mark as production
                </button>
              </p>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="text-[12px] text-danger">
            {error}
          </p>
        )}
      </div>
      {editing && context.id !== DEFAULT_ID && (
        <div className="flex items-center gap-2 border-t border-line px-4 py-3 text-[12px]">
          {confirmingDelete ? (
            <>
              <span className="flex-1 text-muted">Delete '{context.name}' and its sign-in folders?</span>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    const fallback = await ipc.deleteContext(context.id);
                    // Deleting the active context switched to Default.
                    if (fallback) useBridge.getState().setPacProfileMissing(fallback.pacProfileMissing);
                  })
                }
                className="rounded-ctl bg-danger px-2.5 py-1 font-medium text-on-danger"
              >
                Delete
              </button>
              <button type="button" onClick={() => setConfirmingDelete(false)} className="rounded-ctl border border-line-strong px-2.5 py-1 text-muted hover:text-fg">
                Cancel
              </button>
            </>
          ) : (
            <button type="button" onClick={() => setConfirmingDelete(true)} className="rounded-ctl px-1 py-1 text-danger hover:underline">
              Delete context
            </button>
          )}
        </div>
      )}
      <div className="flex items-center gap-2 border-t border-line px-4 py-3">
        {!editing && <span className="flex-1 text-[12px] text-faint">Switch to it from the context menu, then sign in.</span>}
        <div className="ml-auto flex gap-2">
          <Dialog.Close className="rounded-ctl border border-line-strong px-2.5 py-1 text-muted hover:text-fg">Cancel</Dialog.Close>
          <button type="submit" disabled={!name.trim() || busy} className="rounded-ctl bg-accent px-2.5 py-1 font-medium text-on-accent disabled:opacity-50">
            {editing ? "Save" : "Create"}
          </button>
        </div>
      </div>
    </form>
  );
}
