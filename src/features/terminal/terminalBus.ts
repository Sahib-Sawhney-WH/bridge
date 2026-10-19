import type { Terminal } from "@xterm/xterm";
import { ipc } from "../../lib/ipc";
import { useBridge } from "../../lib/store";

let term: Terminal | null = null;

/** The one xterm instance, shared by the terminal pane and anything that runs commands. */
export const terminalBus = {
  attach(t: Terminal) {
    term = t;
  },
  detach() {
    term = null;
  },
  write(text: string) {
    term?.write(text);
  },
  size(): { cols: number; rows: number } {
    return { cols: term?.cols ?? 120, rows: term?.rows ?? 30 };
  },
  focus() {
    term?.focus();
  },
  /** Keystrokes go to the running command if there is one (prompts, device code), else to PowerShell. */
  input(data: string) {
    const run = useBridge.getState().run;
    if (run?.status === "running") void ipc.runWrite(run.runId, data);
    else void ipc.shellWrite(data);
  },
  resized(cols: number, rows: number) {
    void ipc.shellResize(cols, rows);
    const run = useBridge.getState().run;
    if (run?.status === "running") void ipc.runResize(run.runId, cols, rows);
  },
};
