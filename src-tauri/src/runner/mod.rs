mod pty;
pub mod shell;
mod utf8;

use std::collections::HashMap;
use std::io::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

pub use pty::size;
use pty::{pty_err, PtyHandle};

use crate::catalog::adapter::Launcher;
use crate::error::{poisoned, AppError, AppResult};

type Runs = Arc<Mutex<HashMap<String, PtyHandle>>>;

/// Guard for Unix `kill(-pgid, SIGINT)`: 0 signals Bridge's own process group and 1 (`-1`) signals
/// every process the user owns, so only a positive pid strictly above 1 is ever signalled.
#[cfg_attr(not(unix), allow(dead_code))]
fn safe_pgid(pid: Option<u32>) -> Option<i32> {
    pid.and_then(|p| i32::try_from(p).ok()).filter(|&p| p > 1)
}

/// Owns every live pseudo-terminal: one per command run, plus the persistent embedded shell.
/// Bridge never writes input on its own initiative; only `write`/`shell_write` (user keystrokes) and
/// `cancel` (SIGINT on Unix, Ctrl+C on Windows) reach a terminal.
#[derive(Default)]
pub struct Runner {
    runs: Runs,
    shell: Arc<Mutex<Option<PtyHandle>>>,
    next_gen: AtomicU64,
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
        on_exit: impl FnOnce(Option<i32>, u64) + Send + 'static,
    ) -> AppResult<()> {
        if self.runs.lock().map_err(poisoned)?.contains_key(run_id) {
            return Err(AppError::Invalid("That run is already active.".into()));
        }
        let gen = self.next_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let runs = Arc::clone(&self.runs);
        let id = run_id.to_string();
        let started = Instant::now();
        let (ready_tx, ready_rx) = mpsc::channel::<()>();
        let handle = pty::spawn(gen, launcher, args, size(cols, rows), on_data, move |code, reader_handle| {
            // Capture duration right when the child exits, before any ConPTY flush wait.
            let duration_ms = started.elapsed().as_millis() as u64;
            // Wait until the handle is registered, so a fast exit can't leak it.
            let _ = ready_rx.recv();
            // Clear the reaped Unix pid immediately so cancel can never signal a recycled PID.
            #[cfg(unix)]
            if let Ok(mut r) = runs.lock() {
                if let Some(h) = r.get_mut(&id).filter(|h| h.gen == gen) {
                    h.pid = None;
                }
            }
            // ConPTY flushes trailing output shortly after exit; dropping the handle ends the reader.
            #[cfg(windows)]
            std::thread::sleep(Duration::from_millis(150));
            // Take the handle out under the lock, but close the terminal after releasing it.
            let handle = runs.lock().ok().and_then(|mut r| {
                if r.get(&id).is_some_and(|h| h.gen == gen) {
                    r.remove(&id)
                } else {
                    None
                }
            });
            drop(handle);
            // Wait for the reader to emit any remaining buffered bytes before signaling exit.
            let _ = reader_handle.join();
            on_exit(code, duration_ms);
        })?;
        self.runs.lock().map_err(poisoned)?.insert(run_id.to_string(), handle);
        let _ = ready_tx.send(());
        Ok(())
    }

    pub fn write(&self, run_id: &str, data: &str) -> AppResult<()> {
        let writer = self.runs.lock().map_err(poisoned)?.get(run_id).map(|h| Arc::clone(&h.writer));
        if let Some(w) = writer {
            w.lock().map_err(poisoned)?.write_all(data.as_bytes())?;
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

    /// SIGINT on Unix (Ctrl+C on Windows) first; if the process is still alive after 3 seconds, kill it.
    pub fn cancel(&self, run_id: &str) -> AppResult<()> {
        let target_gen = self.runs.lock().map_err(poisoned)?.get(run_id).map(|h| h.gen);
        let Some(expected_gen) = target_gen else {
            return Ok(());
        };

        #[cfg(windows)]
        self.write(run_id, "\u{3}")?;

        #[cfg(unix)]
        {
            let pid = self.runs.lock().map_err(poisoned)?.get(run_id).filter(|h| h.gen == expected_gen).and_then(|h| h.pid);
            if let Some(pgid) = safe_pgid(pid) {
                // SAFETY: `safe_pgid` guarantees `pgid > 1`, so `-pgid` only targets the child's
                // process group (spawned as session leader in its own PTY), never 0 or -1.
                let rc = unsafe { libc::kill(-pgid, libc::SIGINT) };
                if rc != 0 {
                    // Fallback to signalling the child directly if it is not a process group leader.
                    unsafe { libc::kill(pgid, libc::SIGINT) };
                }
            } else {
                self.write(run_id, "\u{3}")?;
            }
        }

        let runs = Arc::clone(&self.runs);
        let id = run_id.to_string();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(3));
            if let Ok(mut r) = runs.lock() {
                if let Some(h) = r.get_mut(&id).filter(|h| h.gen == expected_gen) {
                    #[cfg(unix)]
                    if let Some(pgid) = safe_pgid(h.pid) {
                        unsafe {
                            libc::kill(-pgid, libc::SIGKILL);
                        }
                    }
                    let _ = h.killer.kill();
                }
            }
        });
        Ok(())
    }

    /// Start the persistent embedded shell. Idempotent: if a session is already running this
    /// returns Ok without spawning a second one (`on_data`/`on_exit` are dropped unused), so a
    /// remounting UI never ends up with two shells writing to the same pane.
    pub fn start_shell(
        &self,
        launcher: Launcher,
        cols: u16,
        rows: u16,
        on_data: impl FnMut(String) + Send + 'static,
        on_exit: impl FnOnce() + Send + 'static,
    ) -> AppResult<()> {
        let mut guard = self.shell.lock().map_err(poisoned)?;
        if guard.is_some() {
            return Ok(());
        }
        let gen = self.next_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let shell = Arc::clone(&self.shell);
        let handle = pty::spawn(gen, &launcher, &[], size(cols, rows), on_data, move |_, reader_handle| {
            // Blocks until start_shell has stored the handle (it holds the lock while spawning).
            let handle = shell.lock().ok().and_then(|mut s| {
                if s.as_ref().is_some_and(|h| h.gen == gen) {
                    s.take()
                } else {
                    None
                }
            });
            drop(handle);
            let _ = reader_handle.join();
            on_exit();
        })?;
        *guard = Some(handle);
        Ok(())
    }

    /// Ends the embedded shell (used when the context or default shell changes). Its exit callback
    /// fires, and the UI's restarter starts a fresh one with the new settings/context environment.
    pub fn stop_shell(&self) -> AppResult<()> {
        if let Some(h) = self.shell.lock().map_err(poisoned)?.as_mut() {
            // The result is ignored on purpose: portable-pty 0.9's Windows killer reports an error
            // exactly when TerminateProcess succeeds (its check is inverted). `cancel` does the same.
            let _ = h.killer.kill();
        }
        Ok(())
    }

    pub fn shell_write(&self, data: &str) -> AppResult<()> {
        let writer = self.shell.lock().map_err(poisoned)?.as_ref().map(|h| Arc::clone(&h.writer));
        if let Some(w) = writer {
            w.lock().map_err(poisoned)?.write_all(data.as_bytes())?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
    use std::time::Instant;

    /// ConPTY asks for the cursor position (`ESC[6n`) on start and holds the child until the
    /// terminal answers. In the app xterm.js answers through run_write/shell_write; here the test
    /// plays the terminal emulator.
    #[cfg(windows)]
    const CURSOR_QUERY: &str = "\u{1b}[6n";
    #[cfg(windows)]
    const CURSOR_REPLY: &str = "\u{1b}[1;1R";

    /// Collect output (answering ConPTY cursor queries on Windows via `reply`) until `exit_rx`
    /// fires, `done` holds for the output so far, or the timeout passes.
    fn pump<T>(
        out_rx: &Receiver<String>,
        exit_rx: &Receiver<T>,
        reply: &dyn Fn(&str),
        done: &dyn Fn(&str) -> bool,
        timeout: Duration,
    ) -> (String, Option<T>) {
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
                #[cfg(windows)]
                if d.contains(CURSOR_QUERY) {
                    reply(CURSOR_REPLY);
                }
                #[cfg(not(windows))]
                let _ = reply;
                all.push_str(&d);
            }
        }
        (all, None)
    }

    #[cfg(windows)]
    fn echo_cmd() -> (Launcher, Vec<String>) {
        (
            Launcher { program: PathBuf::from(r"C:\Windows\System32\cmd.exe"), prefix_args: vec!["/d".into(), "/c".into()], env: vec![] },
            vec!["echo".into(), "hello-bridge".into()],
        )
    }

    #[cfg(unix)]
    fn echo_cmd() -> (Launcher, Vec<String>) {
        (
            Launcher { program: PathBuf::from("/bin/sh"), prefix_args: vec!["-c".into()], env: vec![] },
            vec!["echo hello-bridge".into()],
        )
    }

    #[cfg(windows)]
    fn long_cmd() -> (Launcher, Vec<String>, &'static str) {
        (
            Launcher { program: PathBuf::from(r"C:\Windows\System32\PING.EXE"), prefix_args: vec![], env: vec![] },
            vec!["-n".into(), "30".into(), "127.0.0.1".into()],
            "Reply from",
        )
    }

    #[cfg(unix)]
    fn long_cmd() -> (Launcher, Vec<String>, &'static str) {
        (
            Launcher { program: PathBuf::from("/bin/sh"), prefix_args: vec!["-c".into()], env: vec![] },
            vec!["echo bridge-ready; exec sleep 30".into()],
            "bridge-ready",
        )
    }

    #[test]
    fn unix_pgid_guard_refuses_zero_and_one() {
        assert_eq!(safe_pgid(None), None);
        assert_eq!(safe_pgid(Some(0)), None);
        assert_eq!(safe_pgid(Some(1)), None);
        assert_eq!(safe_pgid(Some(u32::MAX)), None);
        assert_eq!(safe_pgid(Some(42)), Some(42));
    }

    #[test]
    fn runs_and_reports_output_and_exit() {
        let runner = Runner::new();
        let (launcher, args) = echo_cmd();
        let (out_tx, out_rx) = channel();
        let (exit_tx, exit_rx) = channel();
        runner
            .start_run("r1", &launcher, &args, 80, 24, move |d| { let _ = out_tx.send(d); }, move |c, _| { let _ = exit_tx.send(c); })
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
        let (launcher, args, marker) = long_cmd();
        let (out_tx, out_rx) = channel();
        let (exit_tx, exit_rx) = channel();
        runner
            .start_run("r2", &launcher, &args, 80, 24, move |d| { let _ = out_tx.send(d); }, move |c, _| { let _ = exit_tx.send(c); })
            .unwrap();
        let reply = |s: &str| runner.write("r2", s).unwrap();
        let (all, exited) = pump(&out_rx, &exit_rx, &reply, &|o| o.contains(marker), Duration::from_secs(10));
        assert!(exited.is_none() && all.contains(marker), "long command never started; output was {all:?}");
        runner.cancel("r2").unwrap();
        // Normally SIGINT / Ctrl+C ends the command at once. When a Windows parent ignores Ctrl+C
        // (Git Bash does), the 3 s kill stops it, so the 8 s limit covers both paths.
        let (all, exited) = pump(&out_rx, &exit_rx, &reply, &|_| false, Duration::from_secs(8));
        assert!(exited.is_some(), "process did not stop; output was {all:?}");
    }

    #[test]
    fn start_shell_twice_keeps_one_session() {
        let runner = Runner::new();
        let default_launcher = || shell::resolve_shell(None, vec![]).launcher;
        let (out_tx, out_rx) = channel();
        let (exit_tx, exit_rx) = channel();
        runner
            .start_shell(default_launcher(), 80, 24, move |d| { let _ = out_tx.send(d); }, move || { let _ = exit_tx.send(()); })
            .unwrap();
        let reply = |s: &str| runner.shell_write(s).unwrap();
        // Send a harmless echo so the test works with PowerShell, zsh, bash, or sh without matching a prompt string.
        runner.shell_write("echo bridge-shell-ok\r").unwrap();
        let (all, exited) = pump(&out_rx, &exit_rx, &reply, &|o| o.contains("bridge-shell-ok"), Duration::from_secs(20));
        assert!(exited.is_none() && all.contains("bridge-shell-ok"), "shell never responded; output was {all:?}");

        // A second start (React StrictMode remount) must not spawn: its callbacks are dropped unused.
        let (out2_tx, out2_rx) = channel::<String>();
        runner.start_shell(default_launcher(), 80, 24, move |d| { let _ = out2_tx.send(d); }, || {}).unwrap();
        assert_eq!(out2_rx.recv_timeout(Duration::from_secs(1)), Err(RecvTimeoutError::Disconnected));

        // The test plays the user here and types `exit` to end the session.
        runner.shell_write("exit\r").unwrap();
        let (all, exited) = pump(&out_rx, &exit_rx, &reply, &|_| false, Duration::from_secs(15));
        assert!(exited.is_some(), "shell did not exit; output was {all:?}");
        assert!(runner.shell.lock().unwrap().is_none(), "exited shell handle was not released");

        // stop_shell ends a running session; the exit callback fires (the UI restarts it).
        let (out3_tx, out3_rx) = channel();
        let (exit3_tx, exit3_rx) = channel();
        runner
            .start_shell(default_launcher(), 80, 24, move |d| { let _ = out3_tx.send(d); }, move || { let _ = exit3_tx.send(()); })
            .unwrap();
        let reply3 = |s: &str| runner.shell_write(s).unwrap();
        runner.shell_write("echo bridge-shell-2\r").unwrap();
        let _ = pump(&out3_rx, &exit3_rx, &reply3, &|o| o.contains("bridge-shell-2"), Duration::from_secs(20));
        runner.stop_shell().unwrap();
        let (_, exited) = pump(&out3_rx, &exit3_rx, &reply3, &|_| false, Duration::from_secs(10));
        assert!(exited.is_some(), "stop_shell did not end the session");
    }

    #[test]
    fn is_running_tracks_live_runs() {
        let runner = Runner::new();
        assert!(!runner.is_running());
        let (launcher, args, marker) = long_cmd();
        let (out_tx, out_rx) = channel();
        let (exit_tx, exit_rx) = channel();
        runner
            .start_run("r3", &launcher, &args, 80, 24, move |d| { let _ = out_tx.send(d); }, move |c, _| { let _ = exit_tx.send(c); })
            .unwrap();
        assert!(runner.is_running());
        let reply = |s: &str| runner.write("r3", s).unwrap();
        let _ = pump(&out_rx, &exit_rx, &reply, &|o| o.contains(marker), Duration::from_secs(10));
        runner.cancel("r3").unwrap();
        let (_, exited) = pump(&out_rx, &exit_rx, &reply, &|_| false, Duration::from_secs(8));
        assert!(exited.is_some());
        assert!(!runner.is_running());
    }
}
