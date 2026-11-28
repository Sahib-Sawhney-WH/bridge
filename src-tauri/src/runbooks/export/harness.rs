//! Test-only helpers for running exported scripts against stub `az`/`pac` commands.
use super::{bash_quote, ps_quote, Target};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

/// Splits the stub's output: arguments end in NUL, and a 0x1E argument ends each call.
pub(super) fn calls(stdout: &[u8]) -> Vec<Vec<String>> {
    let text = String::from_utf8(stdout.to_vec()).unwrap();
    let mut tokens: Vec<&str> = text.split('\0').collect();
    assert_eq!(tokens.pop(), Some(""), "output must end with NUL: {text:?}");
    let mut out = Vec::new();
    let mut call = Vec::new();
    for t in tokens {
        if t == "\x1e" {
            out.push(std::mem::take(&mut call));
        } else {
            call.push(t.to_string());
        }
    }
    assert!(call.is_empty(), "unterminated call: {call:?}");
    out
}

/// A closed temp file: Windows won't let another process open a file this process holds open.
pub(super) fn temp_file(suffix: &str, bytes: &[u8]) -> tempfile::TempPath {
    let mut f = tempfile::Builder::new().suffix(suffix).tempfile().unwrap();
    f.write_all(bytes).unwrap();
    f.into_temp_path()
}

pub(super) fn bash_exe() -> Option<PathBuf> {
    let exe = if cfg!(windows) {
        // Never System32\bash.exe, which is WSL.
        PathBuf::from(std::env::var("ProgramFiles").ok()?).join("Git").join("bin").join("bash.exe")
    } else {
        PathBuf::from("/bin/bash")
    };
    exe.exists().then_some(exe)
}

pub(super) fn found(exe: &str) -> bool {
    Command::new(exe).arg("-NoProfile").arg("-Command").arg("exit 0").output().is_ok_and(|o| o.status.success())
}

fn golden_path(name: &str, target: Target) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/fixtures/runbooks/export")
        .join(format!("{name}.{}", target.extension()))
}

/// The golden `tests/fixtures/runbooks/export/<name>.<ext>`, read with LF line ends
/// (core.autocrlf may check it out with CRLF; the export always uses LF).
pub(super) fn golden_text(name: &str, target: Target) -> String {
    let path = golden_path(name, target);
    std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("{}: {e}. Run with BRIDGE_BLESS=1 to write it.", path.display()))
        .replace("\r\n", "\n")
}

/// Compares `text` with its golden, or writes it when `BRIDGE_BLESS=1`. Read a blessed golden by
/// eye before committing it.
pub(super) fn golden_check(name: &str, target: Target, text: &str) {
    if std::env::var("BRIDGE_BLESS").is_ok_and(|v| v == "1") {
        let path = golden_path(name, target);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        return;
    }
    let path = golden_path(name, target);
    assert_eq!(text, golden_text(name, target), "{target:?} differs from {}", path.display());
}

/// What a stub command prints when its argv starts with `path` (words split on spaces).
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Reply {
    pub path: &'static str,
    pub stdout: &'static str,
    /// The stub reads its stdin to the end first, as a CLI that prompts might.
    pub reads_stdin: bool,
    /// bash only: the stub also runs `env` in a child process and prints what that child inherits.
    pub prints_env: bool,
}

#[derive(Debug)]
pub(super) struct FlowRun {
    pub calls: Vec<Vec<String>>,
    pub stdout: String,
    pub stderr: String,
    pub code: i32,
}

/// The env var that carries reply `i`'s stdout to the stub, so its text is never quoted into code.
fn reply_env(i: usize) -> String {
    format!("BRIDGE_REPLY_{i}")
}

/// The bash stub. Every call is logged to `$BRIDGE_STUB_LOG`; an argument ending in `@fail.example`
/// makes it fail with "simulated failure"; otherwise it prints the first matching reply.
fn bash_stub(replies: &[Reply]) -> String {
    let mut s = String::from(
        "rb_stub() {\n  local a out='' stdin=0 dump=0 hit=0\n  { for a in \"$@\"; do printf '%s\\0' \"$a\"; done; printf '\\036\\0'; } >> \"$BRIDGE_STUB_LOG\"\n",
    );
    for (i, r) in replies.iter().enumerate() {
        let words: Vec<&str> = r.path.split(' ').collect();
        let mut test = format!("[ \"$hit\" = 0 ] && [ \"$#\" -ge {} ]", words.len());
        for (k, w) in words.iter().enumerate() {
            test.push_str(&format!(" && [ \"${{{}}}\" = {} ]", k + 1, bash_quote(w)));
        }
        s.push_str(&format!(
            "  if {test}; then out=\"${{{}}}\"; stdin={}; dump={}; hit=1; fi\n",
            reply_env(i),
            u8::from(r.reads_stdin),
            u8::from(r.prints_env)
        ));
    }
    s.push_str(concat!(
        "  if [ \"$stdin\" = 1 ]; then cat >/dev/null; fi\n",
        "  for a in \"$@\"; do case \"$a\" in *@fail.example) echo 'simulated failure' >&2; return 1;; esac; done\n",
        "  if [ \"$hit\" = 1 ]; then printf '%s' \"$out\"; fi\n",
        // The harness's own variables (replies, the log path) are left out: a reply may hold a fake secret.
        "  if [ \"$dump\" = 1 ]; then ( unset \"${!BRIDGE_REPLY_@}\" BRIDGE_STUB_LOG; env ); fi\n",
        "  return 0\n",
        "}\n",
        "az() { rb_stub az \"$@\"; }\n",
        "pac() { rb_stub pac \"$@\"; }\n",
    ));
    s
}

fn finish(log: &Path, out: std::process::Output) -> FlowRun {
    FlowRun {
        calls: calls(&std::fs::read(log).unwrap()),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        code: out.status.code().unwrap_or(-1),
    }
}

/// Runs `script` through bash with the stub. `None` when there is no bash. `None` values in `env`
/// are removed from the environment.
pub(super) fn run_stub_bash(script: &str, env: &[(&str, Option<&str>)], replies: &[Reply]) -> Option<FlowRun> {
    let exe = bash_exe()?;
    let file = temp_file(".sh", script.as_bytes());
    let log = temp_file(".log", b"");
    let mut cmd = Command::new(exe);
    cmd.arg("-c")
        .arg(format!("{}source \"$1\"", bash_stub(replies)))
        .arg("_")
        .arg(file.to_string_lossy().replace('\\', "/"))
        .env("BRIDGE_STUB_LOG", log.to_string_lossy().replace('\\', "/"));
    for (i, r) in replies.iter().enumerate() {
        cmd.env(reply_env(i), r.stdout);
    }
    for (k, v) in env {
        match v {
            Some(v) => cmd.env(k, v),
            None => cmd.env_remove(k),
        };
    }
    let out = cmd.output().unwrap();
    Some(finish(&log, out))
}

/// True when bash finds `jq` on its PATH. Looked up once per test run.
fn bash_has_jq() -> bool {
    static JQ: OnceLock<bool> = OnceLock::new();
    *JQ.get_or_init(|| {
        bash_exe().is_some_and(|exe| Command::new(exe).args(["-c", "command -v jq"]).output().is_ok_and(|o| o.status.success()))
    })
}

/// Like `run_stub_bash`, but `None` (skip) when jq is missing too: the exported helpers need it.
/// With `BRIDGE_REQUIRE_JQ=1` (set in CI) a missing jq fails the test instead.
pub(super) fn run_flow_bash(script: &str, env: &[(&str, Option<&str>)], replies: &[Reply]) -> Option<FlowRun> {
    if !bash_has_jq() {
        assert!(
            std::env::var("BRIDGE_REQUIRE_JQ").map_or(true, |v| v != "1"),
            "BRIDGE_REQUIRE_JQ=1, but bash can't find jq (winget install jqlang.jq)"
        );
        return None;
    }
    run_stub_bash(script, env, replies)
}

/// True when `pwsh` (PowerShell 7) runs. Looked up once per test run.
pub(super) fn has_pwsh() -> bool {
    static PWSH: OnceLock<bool> = OnceLock::new();
    *PWSH.get_or_init(|| found("pwsh"))
}

/// The PowerShell stub, with the same behaviour as `bash_stub`. It sets `$global:LASTEXITCODE` the
/// way a native program would. Replies print one line at a time, as PowerShell reads native output.
fn ps_stub(replies: &[Reply]) -> String {
    let mut s = String::from(concat!(
        "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ",
        "function rb_stub($prog, $argv) { ",
        "$all = @($prog) + @($argv | ForEach-Object { \"$_\" }); ",
        "$rec = ''; foreach ($a in $all) { $rec += $a + [char]0 }; $rec += [string][char]30 + [char]0; ",
        "[IO.File]::AppendAllText($env:BRIDGE_STUB_LOG, $rec, [Text.UTF8Encoding]::new($false)); ",
        "$out = $null; $stdin = $false; ",
    ));
    for (i, r) in replies.iter().enumerate() {
        let words: Vec<String> = r.path.split(' ').map(ps_quote).collect();
        s.push_str(&format!(
            "if ($null -eq $out -and $all.Count -ge {n} -and (@($all[0..{last}]) -join \"`0\") -ceq (@({w}) -join \"`0\")) {{ $out = [string]$env:{e}; $stdin = ${b} }}; ",
            n = words.len(),
            last = words.len() - 1,
            w = words.join(", "),
            e = reply_env(i),
            b = r.reads_stdin,
        ));
    }
    s.push_str(concat!(
        "if ($stdin) { $null = [Console]::In.ReadToEnd() }; ",
        "foreach ($a in $all) { if ($a.EndsWith('@fail.example')) { [Console]::Error.Write(\"simulated failure`n\"); $global:LASTEXITCODE = 1; return } }; ",
        "$global:LASTEXITCODE = 0; ",
        "if ($null -ne $out -and $out -ne '') { $lines = $out -split \"`n\"; if ($lines[-1] -eq '') { $lines = $lines[0..($lines.Count - 2)] }; $lines } }; ",
        "function az { rb_stub 'az' $args }; function pac { rb_stub 'pac' $args }; ",
    ));
    s
}

/// Runs `script` through PowerShell with the stub. Uses `pwsh` when found, otherwise
/// `powershell.exe` (dropping `#Requires -Version 7.3`). `None` when there is neither.
pub(super) fn run_flow_ps(script: &str, args: &str, env: &[(&str, Option<&str>)], replies: &[Reply]) -> Option<FlowRun> {
    let exe = if has_pwsh() {
        "pwsh"
    } else if has_ps51() {
        "powershell.exe"
    } else {
        return None;
    };
    run_ps_in(exe, script, args, env, replies)
}

/// True on Windows when Windows PowerShell 5.1 (`powershell.exe`) runs. Looked up once per test run.
fn has_ps51() -> bool {
    static PS51: OnceLock<bool> = OnceLock::new();
    *PS51.get_or_init(|| cfg!(windows) && found("powershell.exe"))
}

/// Like `run_flow_ps`, but always Windows PowerShell 5.1, even where `pwsh` is installed (CI's
/// windows-latest has both). `None` off Windows.
pub(super) fn run_flow_ps51(script: &str, args: &str, env: &[(&str, Option<&str>)], replies: &[Reply]) -> Option<FlowRun> {
    if !has_ps51() {
        return None;
    }
    run_ps_in("powershell.exe", script, args, env, replies)
}

fn run_ps_in(exe: &str, script: &str, args: &str, env: &[(&str, Option<&str>)], replies: &[Reply]) -> Option<FlowRun> {
    let script = if exe == "powershell.exe" { script.replace("#Requires -Version 7.3\n", "") } else { script.to_string() };
    let mut bytes = vec![0xEF, 0xBB, 0xBF];
    bytes.extend_from_slice(script.as_bytes());
    let file = temp_file(".ps1", &bytes);
    let log = temp_file(".log", b"");
    let path = file.to_string_lossy().replace('\'', "''");
    let command = format!("{}& '{path}' {args}; exit $LASTEXITCODE", ps_stub(replies));
    let mut cmd = Command::new(exe);
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &command]).env("BRIDGE_STUB_LOG", &log);
    for (i, r) in replies.iter().enumerate() {
        cmd.env(reply_env(i), r.stdout);
    }
    for (k, v) in env {
        match v {
            Some(v) => cmd.env(k, v),
            None => cmd.env_remove(k),
        };
    }
    let out = cmd.output().unwrap();
    Some(finish(&log, out))
}
