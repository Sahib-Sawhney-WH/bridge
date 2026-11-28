import { create } from "zustand";
import { ipc } from "../../lib/ipc";
import type { LoadedRunbook } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { forgetParsed } from "../results/capture";
import type { Capture } from "./capture";

/** The TanStack Query key for `ipc.listRunbooks()`. The palette's Runbooks tab and the add dialog share it. */
export const RUNBOOKS_KEY = ["runbooks"] as const;

/** What the runbook view shows while a step runs. Used by the run buttons. "attention": it ran, but its keep (or loop) needs a look. */
export type StepStatus = "running" | "done" | "failed" | "attention";

/** A request to open the keep dialog for a step, optionally for one field of its result. */
export type KeepTarget = { step: number; field?: string; rows?: number; runId?: string };

/** Run all's progress (ruling 19). `message` is set once it ends; until then it is active. */
export type RunAllState = { step: number; stopping: boolean; message: string | null };

/** How one item of a "for each" loop went. */
export type ItemResult = "waiting" | "running" | "done" | "failed";

/**
 * A "for each" step's last loop: its items (values, memory only), each item's masked command as it ran,
 * each item's result, and why it stopped early.
 */
export type LoopState = { items: string[]; displays: string[]; results: ItemResult[]; note: string | null };

export const KEPT_CLEARED = "Kept values were cleared because you switched context. Run the keeping steps again.";

type RunbookState = {
  /** A captured step waiting for the user to pick a runbook. Holds placeholders, never secret values. */
  pending: Capture | null;
  startCapture: (c: Capture) => void;
  cancelCapture: () => void;
  /** The runbook being viewed. Its `text` is the file's exact content. */
  open: LoadedRunbook | null;
  /** Values for the open runbook's variables. Memory only, cleared on close. */
  values: Record<string, string>;
  setValue: (name: string, value: string) => void;
  stepStatus: Record<number, StepStatus>;
  setStepStatus: (index: number, status: StepStatus | null) => void;
  /** Why a step needs attention, keyed by step index. */
  stepNote: Record<number, string>;
  setStepNote: (index: number, note: string | null) => void;
  keepRequest: KeepTarget | null;
  requestKeep: (target: KeepTarget | null) => void;
  /** Each "for each" step's last loop, keyed by step index. */
  loops: Record<number, LoopState>;
  setLoop: (index: number, loop: LoopState | null) => void;
  /** Sets one item's result of step `index`'s loop. */
  setItemResult: (index: number, item: number, result: ItemResult) => void;
  /** "Stop after this item": the running loop checks it once the current item exits. */
  loopStop: boolean;
  stopLoop: () => void;
  /** True while a loop is gating or running items, so buttons stay locked between items. */
  loopBusy: boolean;
  setLoopBusy: (busy: boolean) => void;
  /** Incremented on every open/close/showLoaded so stale exits from an earlier session never write into a reopened runbook. */
  session: number;
  /** Null when run all has not run since the runbook opened. */
  runAllState: RunAllState | null;
  setRunAllState: (state: RunAllState | null) => void;
  saveError: string | null;
  clearSaveError: () => void;
  /** A runbook-wide message, such as why kept values went. Cleared when a run starts. */
  notice: string | null;
  setNotice: (notice: string | null) => void;
  /** Bumped on every context switch, so a keeping step that started before it keeps nothing. */
  contextEpoch: number;
  /** The context changed: kept values came from the old tenant, so they go. Typed values stay. */
  forgetKept: () => void;
  openRunbook: (slug: string, libraryId?: string) => Promise<void>;
  /** Copies an open mounted-library runbook into Personal and opens the editable copy. */
  copyToPersonal: () => Promise<void>;
  /** Shows a runbook the caller already loaded (an import). */
  showLoaded: (loaded: LoadedRunbook) => void;
  closeRunbook: () => void;
  /**
   * Queued: each edit runs on the text the previous save returned. `structural` (a move or a delete)
   * renumbers the steps, so a successful save clears the Done and Failed labels, which are keyed by index.
   */
  applyEdit: (change: (text: string) => string, opts?: { structural?: boolean }) => Promise<void>;
  /** Runs after every successful save, so the runbook list can refresh. */
  onSaved: (() => void) | null;
  setOnSaved: (fn: (() => void) | null) => void;
};

/** One chain for all edits, so a quick sequence never loses one (ruling 7). */
let chain: Promise<void> = Promise.resolve();
/** Bumped when a failure drops the queue, so edits queued before it are skipped. */
let epoch = 0;
/** Monotonic token for `openRunbook` so out-of-order loads can never overwrite a newer open/close. */
let openSeq = 0;

function clearRunbookConfirm(): void {
  const c = useBridge.getState().confirm;
  if (c?.kind === "loop" || c?.runbook) useBridge.getState().setConfirm(null);
}

/** Plain text for an error that may be a string, an Error or a Tauri error object. */
export function errorText(e: unknown, fallback: string): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  if (e && typeof e === "object" && "message" in e && typeof e.message === "string") return e.message;
  return fallback;
}

export const useRunbook = create<RunbookState>((set, get) => ({
  pending: null,
  startCapture: (c) => set({ pending: c }),
  cancelCapture: () => set({ pending: null }),
  open: null,
  values: {},
  setValue: (name, value) => set((s) => ({ values: { ...s.values, [name]: value } })),
  stepStatus: {},
  setStepStatus: (index, status) =>
    set((s) => {
      const next = { ...s.stepStatus };
      if (status === null) delete next[index];
      else next[index] = status;
      return { stepStatus: next };
    }),
  stepNote: {},
  setStepNote: (index, note) =>
    set((s) => {
      const next = { ...s.stepNote };
      if (note === null) delete next[index];
      else next[index] = note;
      return { stepNote: next };
    }),
  keepRequest: null,
  requestKeep: (keepRequest) => set({ keepRequest }),
  loops: {},
  setLoop: (index, loop) =>
    set((s) => {
      const next = { ...s.loops };
      if (loop === null) delete next[index];
      else next[index] = loop;
      return { loops: next };
    }),
  setItemResult: (index, item, result) =>
    set((s) => {
      const loop = s.loops[index];
      if (!loop || item < 0 || item >= loop.results.length) return s;
      const results = loop.results.slice();
      results[item] = result;
      return { loops: { ...s.loops, [index]: { ...loop, results } } };
    }),
  loopStop: false,
  stopLoop: () => set({ loopStop: true }),
  loopBusy: false,
  setLoopBusy: (loopBusy) => set({ loopBusy }),
  session: 0,
  runAllState: null,
  setRunAllState: (runAllState) => set({ runAllState }),
  saveError: null,
  clearSaveError: () => set({ saveError: null }),
  notice: null,
  setNotice: (notice) => set({ notice }),
  contextEpoch: 0,
  forgetKept: () =>
    set((s) => {
      const contextEpoch = s.contextEpoch + 1;
      if (!s.open) return { contextEpoch };
      const values = { ...s.values };
      const kept = new Set<string>();
      let cleared = false;
      for (const step of s.open.runbook.steps) {
        for (const name of Object.keys(step.keep ?? {})) {
          kept.add(name);
          if (values[name]) cleared = true;
          delete values[name];
        }
      }
      // A loop over a kept list showed the old tenant's items: its last run goes too.
      const loops = { ...s.loops };
      s.open.runbook.steps.forEach((step, i) => {
        if (step.forEach !== undefined && kept.has(step.forEach) && loops[i]) {
          delete loops[i];
          cleared = true;
        }
      });
      return cleared ? { contextEpoch, values, loops, notice: KEPT_CLEARED } : { contextEpoch, values, loops };
    }),
  onSaved: null,
  setOnSaved: (fn) => set({ onSaved: fn }),

  openRunbook: async (slug, libraryId) => {
    const mine = ++openSeq;
    const loaded = libraryId ? await ipc.getRunbook(slug, libraryId) : await ipc.getRunbook(slug);
    if (mine !== openSeq) return;
    get().showLoaded(loaded);
  },
  copyToPersonal: async () => {
    const current = get().open;
    if (!current?.libraryId) return;
    const mine = ++openSeq;
    const copied = await ipc.copyRunbookToPersonal(current.libraryId, current.slug);
    if (mine !== openSeq) return;
    get().showLoaded(copied);
    get().onSaved?.();
  },
  showLoaded: (loaded) => {
    openSeq++;
    // Switching directly between runbooks drops the previous runbook's parsed rows and pending confirms (which may hold secrets).
    forgetParsed();
    clearRunbookConfirm();
    const values: Record<string, string> = {};
    for (const [name, def] of Object.entries(loaded.runbook.variables)) {
      if (!def.secret && def.default !== undefined) values[name] = def.default;
    }
    set((s) => ({
      open: loaded,
      session: s.session + 1,
      values,
      stepStatus: {},
      stepNote: {},
      keepRequest: null,
      loops: {},
      loopStop: false,
      runAllState: null,
      saveError: null,
      notice: null,
    }));
  },
  closeRunbook: () => {
    openSeq++;
    // The last run's rows and any runbook-owned confirmation may hold a secret: they go with the runbook.
    forgetParsed();
    clearRunbookConfirm();
    set((s) => ({
      open: null,
      session: s.session + 1,
      values: {},
      stepStatus: {},
      stepNote: {},
      keepRequest: null,
      loops: {},
      loopStop: false,
      runAllState: null,
      saveError: null,
      notice: null,
    }));
  },

  applyEdit: (change, opts) => {
    const mine = epoch;
    // The edit belongs to the runbook open now. If another one (or none) is open when it runs, skip it.
    const slug = get().open?.slug;
    const libraryId = get().open?.libraryId;
    const run = async () => {
      if (mine !== epoch) return; // an earlier edit failed and dropped the queue
      const current = get().open;
      if (!current || current.slug !== slug || current.libraryId !== libraryId || current.readOnly) return;
      // A save that finishes after the runbook was closed or swapped must not touch the new state.
      const stillOpen = () => get().open?.slug === current.slug && get().open?.libraryId === current.libraryId;
      try {
        const next = change(current.text);
        if (next === current.text) return;
        const saved = current.libraryId
          ? await ipc.saveRunbook(current.slug, next, current.modified, current.libraryId)
          : await ipc.saveRunbook(current.slug, next, current.modified);
        if (!stillOpen()) return;
        if (opts?.structural) {
          // A running step keeps its label: its run clears or replaces it when it ends. Notes, loop results
          // and a keep request (all keyed by index) go with the labels; a running loop keeps its own.
          const running = Object.entries(get().stepStatus).filter(([, st]) => st === "running");
          const loops: Record<number, LoopState> = {};
          for (const [i] of running) {
            const loop = get().loops[Number(i)];
            if (loop) loops[Number(i)] = loop;
          }
          set({ open: saved, saveError: null, stepStatus: Object.fromEntries(running), stepNote: {}, loops, keepRequest: null });
        } else {
          set({ open: saved, saveError: null });
        }
        get().onSaved?.();
      } catch (e) {
        if (!stillOpen()) return;
        epoch++;
        set({ saveError: errorText(e, "Couldn't save the runbook.") });
      }
    };
    chain = chain.then(run, run);
    return chain;
  },
}));
