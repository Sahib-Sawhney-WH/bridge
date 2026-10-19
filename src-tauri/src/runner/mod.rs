mod pty;
mod utf8;

use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

pub use pty::size;
use pty::{pty_err, PtyHandle};

use crate::catalog::adapter::Launcher;
use crate::error::{poisoned, AppResult};

type Runs = Arc<Mutex<HashMap<String, PtyHandle>>>;

/// Owns every live pseudo-terminal: one per command run, plus the persistent PowerShell session.
/// Bridge never writes input on its own initiative; only `write`/`shell_write` (user keystrokes) and
/// `cancel` (Ctrl+C) reach a terminal.
#[derive(Default)]
pub struct Runner {
    runs: Runs,
    shell: Arc<Mutex<Option<PtyHandle>>>,
}

impl Runner {
    pub fn new() -> Self {
        Self::default()
    }

    #[allow(clippy::too_many_arguments)] // mirrors the IPC payload
    pub fn start_run(
        &self,
        run_id: &str,
        launcher: &Launcher,
        args: &[String],
        cols: u16,
        rows: u16,
        on_data: impl FnMut(String) + Send + 'static,
        on_exit: impl FnOnce(Option<i32>) + Send + 'static,
    ) -> AppResult<()> {
        let runs = Arc::clone(&self.runs);
        let id = run_id.to_string();
        let (ready_tx, ready_rx) = mpsc::channel::<()>();
        let handle = pty::spawn(launcher, args, size(cols, rows), on_data, move |code| {
            // Wait until the handle is registered, so a fast exit can't leak it.
            let _ = ready_rx.recv();
            // ConPTY flushes trailing output shortly after exit; dropping the handle ends the reader.
            std::thread::sleep(Duration::from_millis(150));
            // Take the handle out under the lock, but close the terminal after releasing it.
            let handle = runs.lock().ok().and_then(|mut r| r.remove(&id));
            drop(handle);
            on_exit(code);
        })?;
        self.runs.lock().map_err(poisoned)?.insert(run_id.to_string(), handle);
        let _ = ready_tx.send(());
        Ok(())
    }

    pub fn write(&self, run_id: &str, data: &str) -> AppResult<()> {
        if let Some(h) = self.runs.lock().map_err(poisoned)?.get_mut(run_id) {
            h.writer.write_all(data.as_bytes())?;
        }
        Ok(())
    }

    pub fn resize(&self, run_id: &str, cols: u16, rows: u16) -> AppResult<()> {
        if let Some(h) = self.runs.lock().map_err(poisoned)?.get(run_id) {
            h.master.resize(size(cols, rows)).map_err(pty_err)?;
        }
        Ok(())
    }

    /// Whether any command run is live. A poisoned lock reports `true`, so a context switch is
    /// refused rather than allowed blindly.
    pub fn is_running(&self) -> bool {
        self.runs.lock().map(|r| !r.is_empty()).unwrap_or(true)
    }

    /// Ctrl+C first; if the process is still alive after 3 seconds, kill it.
    pub fn cancel(&self, run_id: &str) -> AppResult<()> {
        self.write(run_id, "\u{3}")?;
        let runs = Arc::clone(&self.runs);
        let id = run_id.to_string();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(3));
            if let Ok(mut r) = runs.lock() {
                if let Some(h) = r.get_mut(&id) {
                    let _ = h.killer.kill();
                }
            }
        });
        Ok(())
    }

    /// Start the persistent PowerShell session. Idempotent: if a session is already running this
    /// returns Ok without spawning a second one (`on_data`/`on_exit` are dropped unused), so a
    /// remounting UI never ends up with two shells writing to the same pane.
    pub fn start_shell(
        &self,
        cols: u16,
        rows: u16,
        env: Vec<(String, String)>,
        on_data: impl FnMut(String) + Send + 'static,
        on_exit: impl FnOnce() + Send + 'static,
    ) -> AppResult<()> {
        let mut guard = self.shell.lock().map_err(poisoned)?;
        if guard.is_some() {
            return Ok(());
        }
        let launcher = Launcher {
            program: PathBuf::from(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"),
            prefix_args: vec!["-NoLogo".into()],
            env,
        };
        let shell = Arc::clone(&self.shell);
        let handle = pty::spawn(&launcher, &[], size(cols, rows), on_data, move |_| {
            // Blocks until start_shell has stored the handle (it holds the lock while spawning).
            let handle = shell.lock().ok().and_then(|mut s| s.take());
            drop(handle);
            on_exit();
        })?;
        *guard = Some(handle);
        Ok(())
    }

    /// Ends the embedded PowerShell (used when the context changes). Its exit callback fires,
    /// and the UI's restarter starts a fresh one with the new context's environment.
    pub fn stop_shell(&self) -> AppResult<()> {
        if let Some(h) = self.shell.lock().map_err(poisoned)?.as_mut() {
            // The result is ignored on purpose: portable-pty 0.9's Windows killer reports an error
            // exactly when TerminateProcess succeeds (its check is inverted). `cancel` does the same.
            let _ = h.killer.kill();
        }
        Ok(())
    }

    pub fn shell_write(&self, data: &str) -> AppResult<()> {
        if let Some(h) = self.shell.lock().map_err(poisoned)?.as_mut() {
            h.writer.write_all(data.as_bytes())?;
        }
        Ok(())
    }

    pub fn shell_resize(&self, cols: u16, rows: u16) -> AppResult<()> {
        if let Some(h) = self.shell.lock().map_err(poisoned)?.as_ref() {
            h.master.resize(size(cols, rows)).map_err(pty_err)?;
        }
        Ok(())
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
    use std::time::Instant;

    /// ConPTY asks for the cursor position (`ESC[6n`) on start and holds the child until the
    /// terminal answers. In the app xterm.js answers through run_write/shell_write; here the test
    /// plays the terminal emulator.
    const CURSOR_QUERY: &str = "\u{1b}[6n";
    const CURSOR_REPLY: &str = "\u{1b}[1;1R";

    /// Collect output (answering cursor queries via `reply`) until `exit_rx` fires, `done` holds
    /// for the output so far, or the timeout passes. Returns the output and the exit value, if any.
    fn pump<T>(out_rx: &Receiver<String>, exit_rx: &Receiver<T>, reply: &dyn Fn(&str), done: &dyn Fn(&str) -> bool, timeout: Duration) -> (String, Option<T>) {
        let deadline = Instant::now() + timeout;
        let mut all = String::new();
        while Instant::now() < deadline {
            if let Ok(v) = exit_rx.try_recv() {
                all.extend(out_rx.try_iter());
                return (all, Some(v));
            }
            if done(&all) {
                return (all, None);
            }
            if let Ok(d) = out_rx.recv_timeout(Duration::from_millis(50)) {
                if d.contains(CURSOR_QUERY) {
                    reply(CURSOR_REPLY);
                }
                all.push_str(&d);
            }
        }
        (all, None)
    }

    fn cmd() -> Launcher {
        Launcher { program: PathBuf::from(r"C:\Windows\System32\cmd.exe"), prefix_args: vec!["/d".into(), "/c".into()], env: vec![] }
    }

    #[test]
    fn runs_and_reports_output_and_exit() {
        let runner = Runner::new();
        let (out_tx, out_rx) = channel();
        let (exit_tx, exit_rx) = channel();
        runner
            .start_run("r1", &cmd(), &["echo".into(), "hello-bridge".into()], 80, 24, move |d| { let _ = out_tx.send(d); }, move |c| { let _ = exit_tx.send(c); })
            .unwrap();
        let reply = |s: &str| runner.write("r1", s).unwrap();
        let (all, code) = pump(&out_rx, &exit_rx, &reply, &|_| false, Duration::from_secs(10));
        assert_eq!(code, Some(Some(0)), "output was {all:?}");
        assert!(all.contains("hello-bridge"), "output was {all:?}");
        assert!(runner.runs.lock().unwrap().is_empty(), "finished run handle was not released");
    }

    #[test]
    fn cancel_stops_a_long_command() {
        let runner = Runner::new();
        // Launched directly, like python.exe / pac.launcher.exe in the app (no cmd.exe in between).
        let ping = Launcher { program: PathBuf::from(r"C:\Windows\System32\PING.EXE"), prefix_args: vec![], env: vec![] };
        let (out_tx, out_rx) = channel();
        let (exit_tx, exit_rx) = channel();
        runner
            .start_run("r2", &ping, &["-n".into(), "30".into(), "127.0.0.1".into()], 80, 24, move |d| { let _ = out_tx.send(d); }, move |c| { let _ = exit_tx.send(c); })
            .unwrap();
        let reply = |s: &str| runner.write("r2", s).unwrap();
        let (all, exited) = pump(&out_rx, &exit_rx, &reply, &|o| o.contains("Reply from"), Duration::from_secs(10));
        assert!(exited.is_none() && all.contains("Reply from"), "ping never started; output was {all:?}");
        runner.cancel("r2").unwrap();
        // Normally Ctrl+C ends ping at once. When the test itself was started by a parent that
        // ignores Ctrl+C (Git Bash does), the child inherits that and only the 3 s kill stops it,
        // so the 8 s limit covers both paths.
        let (all, exited) = pump(&out_rx, &exit_rx, &reply, &|_| false, Duration::from_secs(8));
        assert!(exited.is_some(), "process did not stop; output was {all:?}");
    }

    #[test]
    fn start_shell_twice_keeps_one_session() {
        let runner = Runner::new();
        let (out_tx, out_rx) = channel();
        let (exit_tx, exit_rx) = channel();
        runner.start_shell(80, 24, vec![], move |d| { let _ = out_tx.send(d); }, move || { let _ = exit_tx.send(()); }).unwrap();
        let reply = |s: &str| runner.shell_write(s).unwrap();
        let (all, exited) = pump(&out_rx, &exit_rx, &reply, &|o| o.contains("PS "), Duration::from_secs(20));
        assert!(exited.is_none() && all.contains("PS "), "no PowerShell prompt; output was {all:?}");

        // A second start (React StrictMode remount) must not spawn: its callbacks are dropped unused.
        let (out2_tx, out2_rx) = channel::<String>();
        runner.start_shell(80, 24, vec![], move |d| { let _ = out2_tx.send(d); }, || {}).unwrap();
        assert_eq!(out2_rx.recv_timeout(Duration::from_secs(1)), Err(RecvTimeoutError::Disconnected));

        // The test plays the user here and types `exit` to end the session.
        runner.shell_write("exit\r").unwrap();
        let (all, exited) = pump(&out_rx, &exit_rx, &reply, &|_| false, Duration::from_secs(15));
        assert!(exited.is_some(), "shell did not exit; output was {all:?}");
        assert!(runner.shell.lock().unwrap().is_none(), "exited shell handle was not released");

        // stop_shell ends a running session; the exit callback fires (the UI restarts it).
        let (out3_tx, out3_rx) = channel();
        let (exit3_tx, exit3_rx) = channel();
        runner.start_shell(80, 24, vec![], move |d| { let _ = out3_tx.send(d); }, move || { let _ = exit3_tx.send(()); }).unwrap();
        let reply3 = |s: &str| runner.shell_write(s).unwrap();
        let _ = pump(&out3_rx, &exit3_rx, &reply3, &|o| o.contains("PS "), Duration::from_secs(20));
        runner.stop_shell().unwrap();
        let (_, exited) = pump(&out3_rx, &exit3_rx, &reply3, &|_| false, Duration::from_secs(10));
        assert!(exited.is_some(), "stop_shell did not end the session");
    }

    #[test]
    fn is_running_tracks_live_runs() {
        let runner = Runner::new();
        assert!(!runner.is_running());
        let ping = Launcher { program: PathBuf::from(r"C:\Windows\System32\PING.EXE"), prefix_args: vec![], env: vec![] };
        let (out_tx, out_rx) = channel();
        let (exit_tx, exit_rx) = channel();
        runner.start_run("r3", &ping, &["-n".into(), "30".into(), "127.0.0.1".into()], 80, 24, move |d| { let _ = out_tx.send(d); }, move |c| { let _ = exit_tx.send(c); }).unwrap();
        assert!(runner.is_running());
        let reply = |s: &str| runner.write("r3", s).unwrap();
        let _ = pump(&out_rx, &exit_rx, &reply, &|o| o.contains("Reply from"), Duration::from_secs(10));
        runner.cancel("r3").unwrap();
        let (_, exited) = pump(&out_rx, &exit_rx, &reply, &|_| false, Duration::from_secs(8));
        assert!(exited.is_some());
        assert!(!runner.is_running());
    }
}
