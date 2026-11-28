export function restartNotice(shellName = "The shell"): string {
  return `${shellName} keeps closing. Press Enter to try again.`;
}

export const RESTART_NOTICE = restartNotice();
const MAX_RESTARTS = 3;
const WINDOW_MS = 10_000;

type Options = { start: () => void; write: (text: string) => void; now?: () => number; shellName?: () => string };

/**
 * Restarts the embedded shell when it exits, but at most 3 times in 10 seconds, so a shell
 * that dies at once (policy or profile error) can't spawn processes in a tight loop. After that it
 * waits for the user to press Enter, which starts the shell again. It never runs a command.
 */
export function createShellRestarter({ start, write, now = Date.now, shellName = () => "The shell" }: Options) {
  let restarts: number[] = [];
  let stopped = false;
  let expected = false;
  let alive = true;

  const launch = () => {
    alive = true;
    start();
  };

  const restart = () => {
    restarts.push(now());
    write(`\r\n\x1b[2m${shellName()} exited. Restarting...\x1b[0m\r\n`);
    launch();
  };

  return {
    onStartFailed() {
      alive = false;
      expected = false;
    },
    onExit() {
      alive = false;
      if (expected) {
        // Bridge stopped it on purpose (a context or shell switch): restart quietly, without counting.
        expected = false;
        launch();
        return;
      }
      const t = now();
      restarts = restarts.filter((r) => t - r < WINDOW_MS);
      if (restarts.length < MAX_RESTARTS) {
        restart();
        return;
      }
      stopped = true;
      write(`\r\n\x1b[2m${restartNotice(shellName())}\x1b[0m\r\n`);
    },
    /** The backend is about to stop the shell for a context or setting switch. If it isn't running, start it now. */
    expectExit() {
      if (stopped || !alive) {
        stopped = false;
        launch();
        return;
      }
      expected = true;
    },
    /** True when the keystroke was handled here because the shell isn't running. */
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
