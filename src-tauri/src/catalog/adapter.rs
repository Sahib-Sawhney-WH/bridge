use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use super::schema::{Cli, CommandSchema};
use crate::error::{AppError, AppResult};

/// How to start a CLI without going through a .cmd shim (and so without cmd.exe quoting).
#[derive(Clone, Debug, PartialEq)]
pub struct Launcher {
    pub program: PathBuf,
    pub prefix_args: Vec<String>,
    pub env: Vec<(String, String)>,
}

#[derive(Debug, Default)]
pub struct DumpResult {
    pub commands: Vec<CommandSchema>,
    pub skipped: Vec<String>,
}

pub trait CliAdapter: Send + Sync {
    fn cli(&self) -> Cli;
    fn locate(&self) -> Option<Launcher>;
    fn version(&self, launcher: &Launcher) -> AppResult<String>;
    fn dump(&self, launcher: &Launcher, version: &str) -> AppResult<DumpResult>;
}

/// A hidden (no console window) command with `args` and `env` set. Shared by both capture helpers.
fn hidden_command(program: &Path, args: &[String], env: &[(String, String)]) -> Command {
    let mut cmd = Command::new(program);
    cmd.args(args);
    for (k, v) in env {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn start_error(program: &Path, e: std::io::Error) -> AppError {
    AppError::Process(format!("could not start {}: {e}", program.display()))
}

/// Run a process to completion, hidden, capturing output. Returns (exit code, stdout, stderr).
pub fn run_capture(program: &Path, args: &[String], env: &[(String, String)]) -> AppResult<(i32, String, String)> {
    let out = hidden_command(program, args, env).output().map_err(|e| start_error(program, e))?;
    Ok((
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    ))
}

/// `run_capture` with a deadline: once `timeout` passes the process is killed and
/// `AppError::Timeout` returned. Output is drained on threads so a full pipe can't stall the wait.
pub fn run_capture_timeout(program: &Path, args: &[String], env: &[(String, String)], timeout: Duration) -> AppResult<(i32, String, String)> {
    let mut child = hidden_command(program, args, env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| start_error(program, e))?;
    let stdout = child.stdout.take().map(drain);
    let stderr = child.stderr.take().map(drain);
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(e) => {
                // Don't leave the process running when we can no longer wait on it.
                let _ = child.kill();
                let _ = child.wait();
                return Err(e.into());
            }
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(AppError::Timeout(timeout.as_secs().max(1)));
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    Ok((status.code().unwrap_or(-1), collect(stdout), collect(stderr)))
}

fn drain<R: Read + Send + 'static>(mut reader: R) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = reader.read_to_end(&mut buf);
        buf
    })
}

fn collect(handle: Option<std::thread::JoinHandle<Vec<u8>>>) -> String {
    handle.and_then(|h| h.join().ok()).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[cfg(windows)]
    #[test]
    fn a_slow_process_is_killed_at_the_deadline() {
        let started = Instant::now();
        let args: Vec<String> = ["-n", "10", "127.0.0.1"].iter().map(|s| s.to_string()).collect();
        let r = run_capture_timeout(Path::new(r"C:\Windows\System32\PING.EXE"), &args, &[], Duration::from_millis(300));
        assert!(matches!(r, Err(AppError::Timeout(_))), "{r:?}");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[cfg(windows)]
    #[test]
    fn output_is_captured_before_the_deadline() {
        let args: Vec<String> = ["/d", "/c", "echo", "hello"].iter().map(|s| s.to_string()).collect();
        let (code, out, _) = run_capture_timeout(Path::new(r"C:\Windows\System32\cmd.exe"), &args, &[], Duration::from_secs(10)).unwrap();
        assert_eq!(code, 0);
        assert!(out.contains("hello"));
    }

    #[cfg(unix)]
    #[test]
    fn a_slow_process_is_killed_at_the_deadline() {
        let started = Instant::now();
        let r = run_capture_timeout(Path::new("/bin/sleep"), &["5".to_string()], &[], Duration::from_millis(300));
        assert!(matches!(r, Err(AppError::Timeout(_))), "{r:?}");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[test]
    fn output_is_captured_before_the_deadline() {
        let args: Vec<String> = ["-c", "echo hello"].iter().map(|s| s.to_string()).collect();
        let (code, out, _) = run_capture_timeout(Path::new("/bin/sh"), &args, &[], Duration::from_secs(10)).unwrap();
        assert_eq!(code, 0);
        assert!(out.contains("hello"));
    }

    #[test]
    fn a_missing_program_is_an_error_not_a_panic() {
        let dir = tempfile::tempdir().unwrap();
        let r = run_capture_timeout(&dir.path().join("no-such-program"), &[], &[], Duration::from_secs(1));
        assert!(matches!(r, Err(AppError::Process(_))));
    }
}
