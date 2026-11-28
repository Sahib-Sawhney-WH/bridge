import { create } from "zustand";
import type { BuiltCommand, FormValue, FormValues } from "./argv";
import type { RunSource } from "../features/results/table";
import { defaultShellLabel } from "./platform";
import type { CommandSchema, Context, ParamSchema, RunbookTag } from "./schema";

export type Confirm =
  | {
      kind: "repeat";
      argv: string[];
      until: number;
      /** Context in which the repeat confirmation was armed; a context switch invalidates it. */
      contextId: string | null;
      /* which runbook step armed it, so its Run button can show "Run again to confirm" */
      runbook?: RunbookTag;
    }
  | {
      kind: "typeName";
      argv: string[];
      display: string;
      /** The exact command the dialog previews, so it never depends on what the form holds. */
      built: BuiltCommand;
      commandId: string | null;
      expected: string;
      hint: string;
      policyTriggered?: boolean;
      policyReason?: string;
      runbook?: RunbookTag;
      /** Called with the exit code when the confirmed run ends, so a runbook step gets its status. */
      afterExit?: (code: number | null, runId: string) => void;
      /** Carried into the results capture when the confirmed run starts. */
      source?: RunSource;
      /** Called once the confirmed run is about to start (never when it is cancelled). */
      onStart?: OnStart;
    }
  | {
      /** One confirmation for a whole high-risk "for each" loop. In PROD the user types `count`. */
      kind: "loop";
      production: boolean;
      title: string;
      count: number;
      /** Every item's masked preview, in order. */
      displays: string[];
      /** Runs the loop. The dialog clears the confirm first. */
      onConfirm: () => void;
    };

/**
 * Called once a run is going ahead, before the process starts. It may return an undo, called when
 * the backend then refuses the run or it can't spawn, so a run that never happened changes nothing.
 */
export type OnStart = () => (() => void) | void;

export type RunState = {
  runId: string;
  display: string;
  commandId: string | null;
  startedAt: number;
  status: "running" | "done" | "failed";
  exitCode?: number | null;
  durationMs?: number;
  error?: string;
};

type BridgeState = {
  command: CommandSchema | null;
  values: FormValues;
  run: RunState | null;
  paletteOpen: boolean;
  /** The Settings dialog (Ctrl+,). */
  settingsOpen: boolean;
  /** The Audit Export dialog. */
  auditExportOpen: boolean;
  activeContext: Context | null;
  confirm: Confirm | null;
  /** "Show results as a table": adds `-o json` (az) or `--json` (pac) to the argv. Off by default, reset per command. */
  asTable: boolean;
  setAsTable: (on: boolean) => void;
  /** A dialog or menu other than the form is open (the context menu or dialog): Ctrl+Enter must not run. */
  modalOpen: boolean;
  /** Number of open modal/popover guards acquired via `acquireModal`. */
  modalCount: number;
  /** The active context's pac profile that couldn't be selected on the last switch. */
  pacProfileMissing: string | null;
  /** Friendly label of the embedded terminal shell (e.g. "Windows PowerShell", "zsh", "bash"). */
  shellLabel: string;
  setModalOpen: (open: boolean) => void;
  /** Ref-counted modal guard: returns a release function safe to call more than once. */
  acquireModal: () => () => void;
  setPacProfileMissing: (name: string | null) => void;
  setShellLabel: (label: string) => void;
  setActiveContext: (c: Context | null) => void;
  setConfirm: (c: Confirm | null) => void;
  selectCommand: (command: CommandSchema, values?: FormValues, opts?: { asTable?: boolean; prefill?: FormValues }) => void;
  clearCommand: () => void;
  setValue: (name: string, value: FormValue) => void;
  setPaletteOpen: (open: boolean) => void;
  /** Opening Settings also closes the palette. Entry points use `openSettings`, which has the modal guard. */
  setSettingsOpen: (open: boolean) => void;
  /** Opens Settings unless another dialog or a confirmation is open: closing Settings over one would
   *  drop that dialog's Ctrl+Enter guard. Every entry point (Ctrl+,, the gear, the palette) uses this. */
  openSettings: () => void;
  setAuditExportOpen: (open: boolean) => void;
  openAuditExport: () => void;
  startRun: (run: RunState) => void;
  finishRun: (runId: string, exitCode: number | null, durationMs: number) => void;
  failRun: (runId: string, error: string) => void;
};

/** An enum default in the choice's own casing, or nothing if it matches no choice (az has
 *  enum params with boolean defaults, and defaults cased differently from their choices). */
function enumDefault(p: ParamSchema): string | undefined {
  if (typeof p.default !== "string" && typeof p.default !== "number") return undefined;
  const text = String(p.default);
  if (!p.choices?.length) return text;
  return p.choices.find((c) => c.toLowerCase() === text.toLowerCase());
}

function defaults(command: CommandSchema): FormValues {
  const out: FormValues = {};
  for (const p of command.params) {
    if (p.type === "enum") {
      const value = enumDefault(p);
      if (value !== undefined) out[p.name] = value;
    } else if (typeof p.default === "string" || typeof p.default === "boolean") out[p.name] = p.default;
    else if (typeof p.default === "number") out[p.name] = String(p.default);
  }
  return out;
}

/** A pac command's --environment starts as the context's environment: visible and editable, never hidden. */
function withContext(values: FormValues, command: CommandSchema, ctx: Context | null): FormValues {
  const env = ctx?.pacEnvironment;
  if (command.cli !== "pac" || !env || !command.params.some((p) => p.name === "--environment")) return values;
  return { ...values, "--environment": env };
}

export const useBridge = create<BridgeState>()((set) => ({
  command: null,
  values: {},
  asTable: false,
  run: null,
  paletteOpen: false,
  settingsOpen: false,
  auditExportOpen: false,
  activeContext: null,
  confirm: null,
  modalOpen: false,
  modalCount: 0,
  pacProfileMissing: null,
  shellLabel: defaultShellLabel(),
  setModalOpen: (modalOpen) => set((s) => ({ modalOpen, modalCount: modalOpen ? Math.max(1, s.modalCount) : 0 })),
  acquireModal: () => {
    let released = false;
    set((s) => ({
      modalCount: (s.modalOpen && s.modalCount === 0 ? 1 : s.modalCount) + 1,
      modalOpen: true,
    }));
    return () => {
      if (released) return;
      released = true;
      set((s) => {
        const next = Math.max(0, s.modalCount - 1);
        return { modalCount: next, modalOpen: next > 0 };
      });
    };
  },
  setPacProfileMissing: (pacProfileMissing) => set({ pacProfileMissing }),
  setShellLabel: (shellLabel) => set({ shellLabel }),
  setActiveContext: (activeContext) => set({ activeContext }),
  setConfirm: (confirm) => set({ confirm }),
  setAsTable: (asTable) => set({ asTable }),
  selectCommand: (command, values, opts) =>
    set((s) => ({
      command,
      values:
        values ??
        (opts?.prefill
          ? { ...withContext(defaults(command), command, s.activeContext), ...opts.prefill }
          : withContext(defaults(command), command, s.activeContext)),
      asTable: opts?.asTable ?? false,
      paletteOpen: false,
      confirm: null,
    })),
  clearCommand: () => set({ command: null, values: {}, asTable: false, confirm: null }),
  setValue: (name, value) => set((s) => ({ values: { ...s.values, [name]: value } })),
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  setSettingsOpen: (settingsOpen) => set(settingsOpen ? { settingsOpen, paletteOpen: false } : { settingsOpen }),
  openSettings: () =>
    set((s) => (s.modalOpen || s.confirm !== null ? s : { settingsOpen: true, paletteOpen: false })),
  setAuditExportOpen: (auditExportOpen) =>
    set(auditExportOpen ? { auditExportOpen, paletteOpen: false, settingsOpen: false } : { auditExportOpen }),
  openAuditExport: () =>
    set((s) => (s.confirm !== null ? s : { auditExportOpen: true, paletteOpen: false, settingsOpen: false })),
  startRun: (run) => set({ run }),
  finishRun: (runId, exitCode, durationMs) =>
    set((s) => (s.run?.runId === runId ? { run: { ...s.run, status: "done", exitCode, durationMs } } : s)),
  failRun: (runId, error) =>
    set((s) => (s.run?.runId === runId ? { run: { ...s.run, status: "failed", error } } : s)),
}));
