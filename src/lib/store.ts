import { create } from "zustand";
import type { FormValue, FormValues } from "./argv";
import type { CommandSchema, ParamSchema } from "./schema";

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
  selectCommand: (command: CommandSchema, values?: FormValues) => void;
  clearCommand: () => void;
  setValue: (name: string, value: FormValue) => void;
  setPaletteOpen: (open: boolean) => void;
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

export const useBridge = create<BridgeState>()((set) => ({
  command: null,
  values: {},
  run: null,
  paletteOpen: false,
  selectCommand: (command, values) =>
    set({ command, values: values ?? defaults(command), paletteOpen: false }),
  clearCommand: () => set({ command: null, values: {} }),
  setValue: (name, value) => set((s) => ({ values: { ...s.values, [name]: value } })),
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  startRun: (run) => set({ run }),
  finishRun: (runId, exitCode, durationMs) =>
    set((s) => (s.run?.runId === runId ? { run: { ...s.run, status: "done", exitCode, durationMs } } : s)),
  failRun: (runId, error) =>
    set((s) => (s.run?.runId === runId ? { run: { ...s.run, status: "failed", error } } : s)),
}));
