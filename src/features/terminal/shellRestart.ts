export const RESTART_NOTICE = "PowerShell keeps closing. Press Enter to try again.";
const MAX_RESTARTS = 3;
const WINDOW_MS = 10_000;

type Options = { start: () => void; write: (text: string) => void; now?: () => number };

/**
 * Restarts the embedded PowerShell when it exits, but at most 3 times in 10 seconds, so a shell
 * that dies at once (policy or profile error) can't spawn processes in a tight loop. After that it
 * waits for the user to press Enter, which starts PowerShell again. It never runs a command.
 */
export function createShellRestarter({ start, write, now = Date.now }: Options) {
  let restarts: number[] = [];
  let stopped = false;
  let expected = false;

  const restart = () => {
    restarts.push(now());
    write("\r\n\x1b[2mPowerShell exited. Restarting...\x1b[0m\r\n");
    start();
  };

  return {
    onExit() {
      if (expected) {
        // Bridge stopped it on purpose (a context switch): restart quietly, without counting.
        expected = false;
        start();
        return;
      }
      const t = now();
      restarts = restarts.filter((r) => t - r < WINDOW_MS);
      if (restarts.length < MAX_RESTARTS) {
        restart();
        return;
      }
      stopped = true;
      write(`\r\n\x1b[2m${RESTART_NOTICE}\x1b[0m\r\n`);
    },
    /** The backend is about to stop PowerShell for a context switch. If it isn't running, start it now. */
    expectExit() {
      if (stopped) {
        stopped = false;
        start();
        return;
      }
      expected = true;
    },
    /** True when the keystroke was handled here because PowerShell isn't running. */
    onInput(data: string): boolean {
      if (!stopped) return false;
      if (data.includes("\r")) {
        stopped = false;
        restart();
      }
      return true;
    },
  };
}
