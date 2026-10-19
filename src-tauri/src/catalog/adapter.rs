use std::path::{Path, PathBuf};
use std::process::Command;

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

/// Run a process to completion, hidden, capturing output. Returns (exit code, stdout, stderr).
pub fn run_capture(program: &Path, args: &[String], env: &[(String, String)]) -> AppResult<(i32, String, String)> {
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
    let out = cmd
        .output()
        .map_err(|e| AppError::Process(format!("could not start {}: {e}", program.display())))?;
    Ok((
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    ))
}
