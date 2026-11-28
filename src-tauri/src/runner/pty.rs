use std::io::{Read, Write};

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};

use super::utf8::Utf8Carry;
use crate::catalog::adapter::Launcher;
use crate::error::{AppError, AppResult};

pub struct PtyHandle {
    pub writer: Box<dyn Write + Send>,
    pub master: Box<dyn MasterPty + Send>,
    pub killer: Box<dyn ChildKiller + Send + Sync>,
    #[cfg(unix)]
    pub pid: Option<u32>,
}

pub fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.max(2), cols: cols.max(20), pixel_width: 0, pixel_height: 0 }
}

pub fn pty_err(e: impl std::fmt::Display) -> AppError {
    AppError::Process(e.to_string())
}

/// Spawn `launcher + args` in a new pseudo-terminal. `on_data` gets output; `on_exit` gets the exit code
/// once the process ends. The caller owns the returned handle; dropping it closes the terminal.
pub fn spawn(
    launcher: &Launcher,
    args: &[String],
    pty_size: PtySize,
    mut on_data: impl FnMut(String) + Send + 'static,
    on_exit: impl FnOnce(Option<i32>) + Send + 'static,
) -> AppResult<PtyHandle> {
    let pair = native_pty_system().openpty(pty_size).map_err(pty_err)?;
    let mut cmd = CommandBuilder::new(&launcher.program);
    cmd.args(launcher.prefix_args.iter().chain(args.iter()));
    for (k, v) in &launcher.env {
        cmd.env(k, v);
    }
    if let Some(home) = dirs::home_dir() {
        cmd.cwd(home);
    }
    let mut child = pair.slave.spawn_command(cmd).map_err(pty_err)?;
    drop(pair.slave);
    #[cfg(unix)]
    let pid = child.process_id();
    let killer = child.clone_killer();
    let mut reader = pair.master.try_clone_reader().map_err(pty_err)?;
    let writer = pair.master.take_writer().map_err(pty_err)?;

    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut carry = Utf8Carry::default();
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let text = carry.push(&buf[..n]);
                    if !text.is_empty() {
                        on_data(text);
                    }
                }
            }
        }
    });
    std::thread::spawn(move || {
        let code = child.wait().ok().map(|s| s.exit_code() as i32);
        on_exit(code);
    });
    Ok(PtyHandle {
        writer,
        master: pair.master,
        killer,
        #[cfg(unix)]
        pid,
    })
}
