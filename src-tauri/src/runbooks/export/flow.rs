//! Kept values (`keep`), list variables and "for each" loops in the bash and PowerShell exports.
//! A kept value is a script variable set from an earlier command's JSON result. It is never a
//! parameter, an input or an environment read, and the output of a step that keeps a secret is
//! never printed. Kept values and loop items come from data other people control, so the scripts
//! refuse one that would read as a flag and, in PowerShell on Windows, one that cmd would change.
use super::{
    bash_quote, bash_word_in, comment, env_name, label, parsed, ps_quote, ps_word_in, secret_guards, Part, RunbookFile, Step,
    Target,
};
use crate::runbooks::flow::keeper;
use crate::runbooks::Variable;

/// The jq check and the two readers. Both start at the first line that begins with `[` or `{`, so a
/// banner or warning printed before the JSON is skipped. `rb_one` prints with `jq -j`, so no line
/// end (CRLF on some Windows builds) can reach the value. A third argument `noflag` refuses a value
/// that would read as a flag (`-x`, but not a number like `-5`), as the app's `substitute` does.
pub(super) const BASH_HELPERS: &str = r#"{ command -v jq >/dev/null && jq -n '"" | halt_error(0)' >/dev/null 2>&1; } || { echo 'This script needs jq 1.6 or newer to read command results. Install it (for example: sudo apt-get install jq, or winget install jqlang.jq) and run it again.' >&2; exit 1; }
# rb_one prints one field of a command's JSON result; rb_list prints the field of every row, one per line.
rb_one() {
  sed -n '/^[[:space:]]*[[{]/,$p' | jq -js --arg at "$1" --argjson p "$2" --arg nf "${3:-}" '
    ($p | join(".")) as $f | (if length == 0 then [] else .[0] end) as $d
    | (if ($d | type) == "array" then $d else [$d] end) as $r
    | if ($r | length) > 1 then "\($at): expected one \($f), found \($r | length).\n" | halt_error(1) else . end
    | [$r[] | (try getpath($p) catch null) | select(. != null and . != "")] as $v
    | if ($v | length) == 0 then "\($at): expected one \($f), found none.\n" | halt_error(1)
      elif ($v[0] | type) == "object" or ($v[0] | type) == "array" then "\($at): \($f) is not a single value.\n" | halt_error(1)
      else ($v[0] | tostring) as $s
        | if $nf != "" and ($s | startswith("-")) and ($s | test("^-[0-9]+(\\.[0-9]+)?$") | not)
          then "\($at): a value for \($f) starts with '\''-'\'' and would read as a flag.\n" | halt_error(1)
          else $s end end'
}
rb_list() {
  sed -n '/^[[:space:]]*[[{]/,$p' | jq -js --arg at "$1" --argjson p "$2" --arg nf "${3:-}" '
    ($p | join(".")) as $f | (if length == 0 then [] else .[0] end) as $d
    | (if ($d | type) == "array" then $d else [$d] end) as $r
    | [$r[] | (try getpath($p) catch null) | select(. != null and . != "")] as $v
    | if any($v[]; type == "object" or type == "array") then "\($at): \($f) is not a single value.\n" | halt_error(1) else . end
    | [$v[] | tostring | split("\n")[] | sub("^\\s+"; "") | sub("\\s+$"; "") | select(. != "")] as $items
    | if ($items | length) == 0 then "\($at): found no \($f) values.\n" | halt_error(1)
      elif $nf != "" and any($items[]; startswith("-") and (test("^-[0-9]+(\\.[0-9]+)?$") | not))
      then "\($at): a value for \($f) starts with '\''-'\'' and would read as a flag.\n" | halt_error(1)
      else $items[] + "\n" end'
}"#;

/// `Assert-RbValue`: written whenever a runbook keeps values or loops. On Windows, `az` and `pac` are
/// `.cmd` files: cmd parses `& | < > ^ % !`, a `)` closes the `IF EXIST (...)` block around `%*`, a
/// line break silently drops the rest of the command line (exit 0), a CR is dropped, and Windows
/// PowerShell splits on `"`. A kept value or loop item holding one is refused, without printing it
/// (it may be secret). So is one with whitespace that ends in `\`: legacy argument passing (Windows
/// PowerShell 5.1, and pwsh 7.3+ for `.cmd` files unless the script sets `Standard`) quotes it as
/// `"a b\"`, where `\"` reads as an escaped quote and the arguments after it are silently swallowed.
/// `$env:OS` comes first, so 5.1 under Set-StrictMode never reads `$IsWindows`, and the passing mode
/// is read only where it exists.
pub(super) const PS_CHECK: &str = r##"# Assert-RbValue stops before a value that cmd (az.cmd, pac.cmd) would run or change, or that would read as a flag.
function Assert-RbValue([string]$At, [string]$What, [string]$Value, [switch]$NoFlag) {
    if ($env:OS -eq 'Windows_NT' -or $IsWindows) {
        $bad = @($Value.ToCharArray() | Where-Object { "&|<>^%`"!()`r`n".Contains([string]$_) } | Select-Object -Unique | ForEach-Object {
            if ($_ -eq "`n") { 'a line break' } elseif ($_ -eq "`r") { 'a carriage return' } else { [string]$_ }
        })
        if ($bad.Count -gt 0) { [Console]::Error.Write("${At}: $What contains $($bad -join ' '), which cmd would run or change.`n"); exit 1 }
        $standard = $PSVersionTable.PSVersion.Major -ge 7 -and (Test-Path variable:PSNativeCommandArgumentPassing) -and $PSNativeCommandArgumentPassing -eq 'Standard'
        if (-not $standard -and $Value -match '\s' -and $Value.EndsWith('\')) {
            [Console]::Error.Write("${At}: $What contains a space and ends in \, which PowerShell would pass to cmd wrongly.`n"); exit 1
        }
    }
    if ($NoFlag -and $Value.StartsWith('-') -and $Value -notmatch '^-[0-9]+(\.[0-9]+)?$') {
        [Console]::Error.Write("${At}: a value for $What starts with '-' and would read as a flag.`n"); exit 1
    }
}"##;

/// `Get-RbField`: the PowerShell reader, with the same rules and messages as `rb_one`/`rb_list`.
/// Messages end in "`n" (not WriteLine), so they read the same on every platform.
pub(super) const PS_HELPERS: &str = r#"# Get-RbField reads one field of a command's JSON result (-List: the field of every row).
function Get-RbField([object[]]$Lines, [string]$At, [string[]]$Path, [switch]$List, [switch]$NoFlag) {
    $f = $Path -join '.'
    $text = (@($Lines) | ForEach-Object { "$_" }) -join "`n"
    $m = [regex]::Match($text, '(?m)^[ \t]*[\[{]')
    $data = if ($m.Success) { $text.Substring($m.Index) | ConvertFrom-Json } else { $null }
    # Windows PowerShell 5.1 returns a JSON array as one object, 7 enumerates it: @() evens them out.
    $rows = @(if ($null -ne $data) { $data })
    if (-not $List -and $rows.Count -gt 1) { [Console]::Error.Write("${At}: expected one $f, found $($rows.Count).`n"); exit 1 }
    $values = @(foreach ($row in $rows) {
        $v = $row
        foreach ($seg in $Path) {
            # Own keys, matched case-sensitively, as the app reads them.
            $p = if ($v -is [System.Management.Automation.PSCustomObject]) { @($v.PSObject.Properties | Where-Object { $_.Name -ceq $seg })[0] }
            $v = if ($p) { $p.Value } else { $null }
        }
        if ($null -ne $v -and -not ($v -is [string] -and $v -eq '')) { ,$v }
    })
    foreach ($v in $values) {
        if ($v -is [System.Management.Automation.PSCustomObject] -or $v -is [System.Array]) { [Console]::Error.Write("${At}: $f is not a single value.`n"); exit 1 }
    }
    $items = @(foreach ($v in $values) {
        if ($v -is [bool]) { if ($v) { 'true' } else { 'false' } } else { [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0}', $v) }
    })
    if ($List) {
        $items = @($items | ForEach-Object { $_ -split "`n" } | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
        if ($items.Count -eq 0) { [Console]::Error.Write("${At}: found no $f values.`n"); exit 1 }
        foreach ($item in $items) { Assert-RbValue -At $At -What $f -Value $item -NoFlag:$NoFlag }
        return ,$items
    }
    if ($items.Count -eq 0) { [Console]::Error.Write("${At}: expected one $f, found none.`n"); exit 1 }
    Assert-RbValue -At $At -What $f -Value $items[0] -NoFlag:$NoFlag
    return $items[0]
}"#;

pub(super) fn uses_keep(rb: &RunbookFile) -> bool {
    rb.steps.iter().any(|s| !s.keep.is_empty())
}

pub(super) fn uses_loop(rb: &RunbookFile) -> bool {
    rb.steps.iter().any(|s| s.for_each.is_some())
}

/// The variables a person types in: every variable no step keeps.
pub(super) fn typed(rb: &RunbookFile) -> impl Iterator<Item = (&String, &Variable)> {
    rb.variables.iter().filter(move |(name, _)| keeper(rb, name).is_none())
}

/// Kept variables are set by the script itself. Unsetting them first means a value already in the
/// environment is never read, and a kept value (a secret included) is never exported to a child process.
pub(super) fn bash_unset_kept(rb: &RunbookFile) -> Option<String> {
    let kept: Vec<String> = rb.steps.iter().flat_map(|s| s.keep.keys()).map(|v| env_name(v)).collect();
    (!kept.is_empty()).then(|| format!("unset {}", kept.join(" ")))
}

/// True when some step's argv element starts with `${var}`: there a value starting with `-` would
/// read as a flag, so the app's `substitute` refuses it, and the scripts must too.
fn starts_an_element(rb: &RunbookFile, var: &str) -> bool {
    rb.steps
        .iter()
        .flat_map(|s| &s.argv)
        .any(|a| matches!(crate::runbooks::parts(a).ok().as_deref(), Some([Part::Var(v), ..]) if v == var))
}

/// True when the step keeps a variable that is secret: its output is never printed.
fn keeps_secret(rb: &RunbookFile, step: &Step) -> bool {
    step.keep.keys().any(|v| rb.variables.get(v).is_some_and(|x| x.secret))
}

fn is_list(rb: &RunbookFile, var: &str) -> bool {
    rb.variables.get(var).is_some_and(|x| x.list)
}

/// A field path as a JSON array of its segments, e.g. `["properties","id"]`.
fn path_json(field: &str) -> String {
    serde_json::Value::from(field.split('.').collect::<Vec<_>>()).to_string()
}

fn bash_line_in(p: &[Vec<Part>], each: Option<&str>) -> String {
    p.iter().map(|w| bash_word_in(w, each)).collect::<Vec<_>>().join(" ")
}

fn ps_line_in(p: &[Vec<Part>], each: Option<&str>) -> String {
    p.iter().map(|w| ps_word_in(w, each)).collect::<Vec<_>>().join(" ")
}

/// One step of a bash script: its comment, then the plain, keep or loop shape.
pub(super) fn bash_step(rb: &RunbookFile, n: usize, step: &Step, p: &[Vec<Part>]) -> Vec<String> {
    let mut out = vec![comment(&format!("Step {n}: {}", step.title))];
    let at = bash_quote(&format!("Step {n}"));
    if let Some(each) = &step.for_each {
        let line = bash_line_in(p, Some(each));
        // Items arrive on fd 3, so a command that reads stdin can't eat the rest of them. Carriage
        // returns are removed first and `read` trims spaces and tabs, so a pasted CRLF list runs clean.
        let read = "while IFS=$' \\t\\r' read -r rb_item <&3; do";
        let done = format!("done 3<<< \"${{{}//$'\\r'/}}\"", env_name(each));
        if starts_an_element(rb, each) {
            // Checked before any item runs, so a bad item can't stop the loop half-way.
            out.push(read.to_string());
            out.push(format!(
                "  if [[ \"$rb_item\" == -* && ! \"$rb_item\" =~ ^-[0-9]+(\\.[0-9]+)?$ ]]; then echo \"Step {n}: a value for {each} starts with '-' and would read as a flag.\" >&2; exit 1; fi"
            ));
            out.push(done.clone());
        }
        out.push("rb_failed=(); rb_total=0".to_string());
        out.push(read.to_string());
        out.push("  [ -n \"$rb_item\" ] || continue".to_string());
        out.push("  rb_total=$((rb_total + 1))".to_string());
        out.push(format!("  {line} || rb_failed+=(\"$rb_item\")"));
        out.push(done);
        out.push("if [ \"${#rb_failed[@]}\" -gt 0 ]; then".to_string());
        out.push(format!("  echo \"Step {n}: ${{#rb_failed[@]}} of ${{rb_total}} items failed:\" >&2"));
        out.push("  printf '%s\\n' \"${rb_failed[@]}\" >&2".to_string());
        out.push(if step.stop_on_failure { "  exit 1" } else { "  rb_status=1" }.to_string());
        out.push("fi".to_string());
        return out;
    }
    let line = bash_line_in(p, None);
    if step.keep.is_empty() {
        out.push(if step.stop_on_failure { line } else { format!("{line} || true") });
        return out;
    }
    out.push(format!("rb_out=$( {line} )"));
    if !keeps_secret(rb, step) {
        out.push("printf '%s\\n' \"$rb_out\"".to_string());
    }
    for (var, field) in &step.keep {
        let reader = if is_list(rb, var) { "rb_list" } else { "rb_one" };
        let noflag = if starts_an_element(rb, var) { " noflag" } else { "" };
        out.push(format!(
            "{}=$( printf '%s\\n' \"$rb_out\" | {reader} {at} {}{noflag} )",
            env_name(var),
            bash_quote(&path_json(field))
        ));
    }
    if keeps_secret(rb, step) {
        out.push("unset rb_out".to_string());
    }
    out
}

/// A list's items in PowerShell, one item per line everywhere: each element is split on line ends,
/// trimmed, and blanks dropped.
fn ps_items(var: &str) -> String {
    format!("@(${var} | ForEach-Object {{ \"$_\" -split \"`n\" }} | ForEach-Object {{ $_.Trim() }} | Where-Object {{ $_ -ne '' }})")
}

/// The app's message for a list with no items: "Fill in Team members."
fn fill_in(rb: &RunbookFile, name: &str) -> String {
    format!("Fill in {}.", label(rb, name))
}

/// Stops a typed list that holds no item after trimming (blank lines, spaces, or CI's " , "), as the
/// app does, before any command runs.
pub(super) fn bash_list_filled(rb: &RunbookFile, name: &str) -> String {
    let x = env_name(name);
    format!("[[ \"${{{x}:-}}\" == *[![:space:]]* ]] || {{ echo {} >&2; exit 1; }}", bash_quote(&fill_in(rb, name)))
}

/// The PowerShell form of `bash_list_filled`: `[Parameter(Mandatory)]` accepts `' '`.
pub(super) fn ps_list_filled(rb: &RunbookFile, name: &str) -> String {
    format!(
        "if ({}.Count -eq 0) {{ [Console]::Error.Write({} + \"`n\"); exit 1 }}",
        ps_items(name),
        ps_quote(&fill_in(rb, name))
    )
}

/// One step of a PowerShell script: its comment, then the plain, keep or loop shape.
pub(super) fn ps_step(rb: &RunbookFile, n: usize, step: &Step, p: &[Vec<Part>]) -> Vec<String> {
    let mut out = vec![comment(&format!("Step {n}: {}", step.title))];
    let failed = ps_quote(&format!("Step {n} failed: {}", step.title));
    let at = ps_quote(&format!("Step {n}"));
    if let Some(each) = &step.for_each {
        let line = ps_line_in(p, Some(each));
        let items = ps_items(each);
        let noflag = if starts_an_element(rb, each) { " -NoFlag" } else { "" };
        // Every item is checked before any runs, so a bad item can't stop the loop half-way.
        out.push(format!(
            "foreach ($rb_item in {items}) {{ Assert-RbValue -At {at} -What {} -Value $rb_item{noflag} }}",
            ps_quote(each)
        ));
        out.push("$rb_failed = @(); $rb_total = 0".to_string());
        out.push(format!("foreach ($rb_item in {items}) {{"));
        out.push("    $rb_total++".to_string());
        out.push("    try {".to_string());
        out.push(format!("        {line}"));
        out.push("        if ($LASTEXITCODE -ne 0) { $rb_failed += $rb_item }".to_string());
        out.push("    } catch { $rb_failed += $rb_item }".to_string());
        out.push("}".to_string());
        out.push("if ($rb_failed.Count -gt 0) {".to_string());
        out.push(format!("    [Console]::Error.Write(\"Step {n}: $($rb_failed.Count) of $rb_total items failed:`n\")"));
        out.push("    [Console]::Error.Write(($rb_failed -join \"`n\") + \"`n\")".to_string());
        out.push(if step.stop_on_failure { "    exit 1" } else { "    $rb_status = 1" }.to_string());
        out.push("}".to_string());
        return out;
    }
    let line = ps_line_in(p, None);
    if step.keep.is_empty() {
        if step.stop_on_failure {
            out.push(line);
            out.push(format!("if ($LASTEXITCODE -ne 0) {{ throw {failed} }}"));
        } else {
            out.push(format!("try {{ {line} }} catch {{ Write-Warning $_ }}"));
        }
        return out;
    }
    out.push(format!("$rb_out = {line}"));
    out.push(format!("if ($LASTEXITCODE -ne 0) {{ throw {failed} }}"));
    if !keeps_secret(rb, step) {
        out.push("$rb_out | Out-Host".to_string());
    }
    for (var, field) in &step.keep {
        let segs: Vec<String> = field.split('.').map(ps_quote).collect();
        let list = if is_list(rb, var) { " -List" } else { "" };
        let noflag = if starts_an_element(rb, var) { " -NoFlag" } else { "" };
        out.push(format!("${var} = Get-RbField -Lines $rb_out -At {at} -Path @({}){list}{noflag}", segs.join(", ")));
    }
    if keeps_secret(rb, step) {
        out.push("$rb_out = $null".to_string());
    }
    out
}

/// CI passes a list input as one comma-separated string. This turns it into the one-item-per-line text
/// the loop reads: carriage returns are removed first, then each comma becomes a line end.
fn ci_list_conversion(var: &str) -> String {
    let x = env_name(var);
    format!("{x}=$( printf '%s' \"${{{x}:-}}\" | tr -d '\\r' | tr ',' '\\n' )")
}

/// The script of one CI step that holds a loop in the per-step layout: its secret guards, the
/// conversion of its list, the loop, and an exit that is non-zero when any item failed.
pub(super) fn ci_loop_script(rb: &RunbookFile, n: usize, step: &Step, p: &[Vec<Part>], target: Target) -> String {
    let mut lines = vec!["rb_status=0".to_string()];
    lines.extend(secret_guards(rb, p, target));
    if let Some(each) = step.for_each.as_deref().filter(|e| is_list(rb, e) && keeper(rb, e).is_none()) {
        lines.push(ci_list_conversion(each));
        lines.push(bash_list_filled(rb, each));
    }
    lines.extend(bash_step(rb, n, step, p));
    lines.push("exit \"$rb_status\"".to_string());
    lines.join("\n")
}

/// A plain step that may fail without stopping the run.
fn continues_in_ci(step: &Step) -> bool {
    step.for_each.is_none() && step.keep.is_empty() && !step.stop_on_failure
}

/// A runbook with `keep` as the script of ONE CI step (a kept value lives in a script variable, so it
/// can't cross steps): the helpers, a guard for every typed secret any step uses, one conversion per
/// typed list, then every step as the bash export writes it.
pub(super) fn ci_one_step_script(rb: &RunbookFile, target: Target) -> Result<String, String> {
    let all: Vec<Vec<Vec<Part>>> =
        rb.steps.iter().enumerate().map(|(i, s)| parsed(s, i + 1)).collect::<Result<_, _>>()?;
    let mut lines = vec!["set -euo pipefail".to_string(), BASH_HELPERS.to_string()];
    let status = uses_loop(rb) || rb.steps.iter().any(continues_in_ci);
    if status {
        lines.push("rb_status=0".to_string());
    }
    let flat: Vec<Vec<Part>> = all.iter().flatten().cloned().collect();
    lines.extend(secret_guards(rb, &flat, target));
    if let Some(unset) = bash_unset_kept(rb) {
        lines.push(unset);
    }
    for (name, _) in typed(rb).filter(|(_, v)| v.list) {
        lines.push(ci_list_conversion(name));
        lines.push(bash_list_filled(rb, name));
    }
    for ((i, step), p) in rb.steps.iter().enumerate().zip(&all) {
        if continues_in_ci(step) {
            // A failure the runbook says to continue past still turns the job red at the end.
            let n = i + 1;
            lines.push(comment(&format!("Step {n}: {}", step.title)));
            lines.push(format!(
                "{} || {{ rb_status=1; echo 'Step {n} failed; continuing.' >&2; }}",
                bash_line_in(p, None)
            ));
        } else {
            lines.extend(bash_step(rb, i + 1, step, p));
        }
    }
    if status {
        lines.push("exit \"$rb_status\"".to_string());
    }
    Ok(lines.join("\n"))
}

/// The bash lines for a typed variable: a default, or a check that stops when it's missing (and,
/// for a list, when it holds no item).
pub(super) fn bash_variable(rb: &RunbookFile, name: &str, var: &Variable) -> String {
    let x = env_name(name);
    let lbl = label(rb, name);
    if let Some(d) = &var.default {
        return format!("{x}=${{{x}:-{}}}", bash_quote(d));
    }
    let msg = if var.secret {
        format!("Set {x} ({lbl}). It is a secret, so it has no default.")
    } else if var.list {
        format!("Set {x} ({lbl}), one item per line.")
    } else {
        format!("Set {x} ({lbl}).")
    };
    let set = format!("[ -n \"${{{x}:-}}\" ] || {{ echo {} >&2; exit 1; }}", bash_quote(&msg));
    if var.list {
        format!("{set}\n{}", bash_list_filled(rb, name))
    } else {
        set
    }
}

#[cfg(test)]
mod tests {
    use super::super::harness::{
        golden_check, golden_text, run_flow_bash, run_flow_ps, run_flow_ps51, run_stub_bash, FlowRun, Reply,
    };
    use super::super::{export, Target};
    use crate::runbooks::{parse_yaml, RunbookFile};

    const ENV_ID: &str = "6a2f1c0e-0000-4000-8000-00000000c2e1";
    const CREATE_JSON: &str = include_str!("../../../../tests/fixtures/runbooks/outputs/pac-admin-create.json");
    const MEMBERS_JSON: &str = include_str!("../../../../tests/fixtures/runbooks/outputs/az-ad-group-member-list.json");
    const SP_JSON: &str = include_str!("../../../../tests/fixtures/runbooks/outputs/az-ad-sp-create-for-rbac.json");
    const JQ_MSG: &str = "This script needs jq 1.6 or newer to read command results. Install it (for example: sudo apt-get install jq, or winget install jqlang.jq) and run it again.\n";
    const TAIL: &str = "Step 3: 1 of 3 items failed:\ncasey@fail.example\n";

    fn create() -> Reply {
        Reply { path: "pac admin create", stdout: CREATE_JSON, reads_stdin: false, prints_env: false }
    }

    fn members() -> Reply {
        Reply { path: "az ad group member list", stdout: MEMBERS_JSON, reads_stdin: false, prints_env: false }
    }

    fn rb(yaml: &str) -> RunbookFile {
        parse_yaml(yaml).unwrap()
    }

    fn setup() -> RunbookFile {
        rb(include_str!("../../../../tests/fixtures/runbooks/setup.yaml"))
    }

    fn team() -> RunbookFile {
        rb(include_str!("../../../../tests/fixtures/runbooks/team.yaml"))
    }

    fn text(rb: &RunbookFile, t: Target) -> String {
        export(rb, t).unwrap().text
    }

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    fn create_call() -> Vec<String> {
        v(&["pac", "admin", "create", "--name", "c2-sandbox", "--type", "Sandbox", "--json"])
    }

    fn assign(user: &str) -> Vec<String> {
        v(&["pac", "admin", "assign-user", "--environment", ENV_ID, "--user", user, "--role", "Basic User"])
    }

    fn setup_calls() -> Vec<Vec<String>> {
        vec![
            create_call(),
            v(&["az", "ad", "group", "member", "list", "--group", "team-c2", "-o", "json"]),
            assign("avery@fabrikam.example"),
            assign("casey@fail.example"),
            assign("rowan@fabrikam.example"),
        ]
    }

    /// stderr with CRLF read as LF: a Windows jq may write its messages in text mode.
    fn err(run: &FlowRun) -> String {
        run.stderr.replace("\r\n", "\n")
    }

    /// F4: no argument may carry a carriage return from a Windows jq or a pasted list.
    fn no_cr(run: &FlowRun) {
        assert!(run.calls.iter().flatten().all(|a| !a.contains('\r')), "{:?}", run.calls);
    }

    fn check_setup_run(shell: &str, run: &FlowRun) {
        assert_eq!(run.calls, setup_calls(), "{shell}: {}", run.stderr);
        no_cr(run);
        assert_eq!(run.code, 1, "{shell}: {}", run.stderr);
        assert!(err(run).ends_with(TAIL), "{shell}: {}", run.stderr);
        // A non-secret step's captured output is printed, as the CLI would have printed it.
        assert!(run.stdout.contains(ENV_ID), "{shell}: {}", run.stdout);
    }

    /// A no-keep runbook with a typed list: its bash export needs no jq, so it runs wherever bash does.
    const LOOP_ONLY: &str = concat!(
        "name: Show each member\nvariables:\n  members: { label: Team members, list: true }\nsteps:\n",
        "  - title: Show the member\n    argv: [\"az\", \"ad\", \"user\", \"show\", \"--id\", \"${members}\"]\n",
        "    forEach: members\n    stopOnFailure: false\n",
    );

    fn show(id: &str) -> Vec<String> {
        v(&["az", "ad", "user", "show", "--id", id])
    }

    #[test]
    fn setup_exports_match_the_goldens() {
        let rb = setup();
        for t in [Target::PowerShell, Target::Bash] {
            golden_check("setup", t, &text(&rb, t));
        }
    }

    #[test]
    fn old_runbooks_export_byte_for_byte_as_before() {
        // Read the tricky goldens directly: this test never blesses them.
        let tricky = rb(include_str!("../../../../tests/fixtures/runbooks/tricky.yaml"));
        for t in [Target::PowerShell, Target::Bash] {
            let got = text(&tricky, t);
            assert_eq!(got, golden_text("tricky", t), "{t:?}");
            for word in ["jq", "rb_status", "Get-RbField", "rb_out", "unset"] {
                assert!(!got.contains(word), "{t:?} contains {word}");
            }
        }
        let rotate = rb(include_str!("../../../../tests/fixtures/runbooks/rotate.yaml"));
        for t in [Target::PowerShell, Target::Bash] {
            assert!(!text(&rotate, t).contains("rb_"), "{t:?}");
        }
    }

    #[test]
    fn bash_setup_runs_end_to_end_against_the_stub() {
        let script = text(&setup(), Target::Bash);
        // RB_ENV and RB_MEMBERS in the environment must never stand in for the kept values.
        let env = [
            ("RB_NAME", Some("c2-sandbox")),
            ("RB_GROUP", Some("team-c2")),
            ("RB_ENV", Some("wrong-env")),
            ("RB_MEMBERS", Some("intruder@fabrikam.example")),
        ];
        let Some(run) = run_flow_bash(&script, &env, &[create(), members()]) else {
            println!("skipped: bash with jq not found (winget install jqlang.jq)");
            return;
        };
        check_setup_run("bash", &run);
    }

    #[test]
    fn powershell_setup_runs_end_to_end_against_the_stub() {
        let script = text(&setup(), Target::PowerShell);
        let env = [("RB_ENV", Some("wrong-env")), ("RB_MEMBERS", Some("intruder@fabrikam.example"))];
        let Some(run) = run_flow_ps(&script, "-name c2-sandbox -group team-c2", &env, &[create(), members()]) else {
            println!("skipped: no PowerShell");
            return;
        };
        check_setup_run("PowerShell", &run);
    }

    #[test]
    fn typed_lists_run_in_both_shells() {
        let team = team();
        let want = vec![create_call(), assign("a@fabrikam.example"), assign("b@fabrikam.example")];
        let bash = text(&team, Target::Bash);
        assert!(bash.contains("Set RB_MEMBERS (Team members), one item per line."), "{bash}");
        let env = [("RB_NAME", Some("c2-sandbox")), ("RB_MEMBERS", Some("a@fabrikam.example\r\n  b@fabrikam.example \n\n"))];
        match run_flow_bash(&bash, &env, &[create()]) {
            Some(run) => {
                assert_eq!(run.calls, want, "bash: {}", run.stderr);
                no_cr(&run);
                assert_eq!(run.code, 0, "bash: {}", run.stderr);
            }
            None => println!("skipped: bash with jq not found (winget install jqlang.jq)"),
        }
        // An empty typed list stops before any step runs.
        if let Some(run) = run_stub_bash(&bash, &[("RB_NAME", Some("c2-sandbox")), ("RB_MEMBERS", None)], &[create()]) {
            if run.stderr.contains("jq") {
                println!("skipped: the empty-list check runs after the jq check, and jq is missing");
            } else {
                assert!(run.calls.is_empty());
                assert_eq!(err(&run), "Set RB_MEMBERS (Team members), one item per line.\n");
            }
        }
        let ps = text(&team, Target::PowerShell);
        assert!(ps.contains("[Parameter(Mandatory)][string[]]$members"), "{ps}");
        match run_flow_ps(&ps, "-name c2-sandbox -members 'a@fabrikam.example',' b@fabrikam.example '", &[], &[create()]) {
            Some(run) => {
                assert_eq!(run.calls, want, "PowerShell: {}", run.stderr);
                no_cr(&run);
                assert_eq!(run.code, 0, "PowerShell: {}", run.stderr);
            }
            None => println!("skipped: no PowerShell"),
        }
        // Without keep, bash needs no jq: CRLF, stray spaces and blank lines, with spaces before a CR.
        let loop_only = text(&rb(LOOP_ONLY), Target::Bash);
        assert!(!loop_only.contains("jq"), "{loop_only}");
        let list = "a@fabrikam.example\r\n  b@fabrikam.example \n\n  c@fabrikam.example \r\n\r\n";
        let Some(run) = run_stub_bash(&loop_only, &[("RB_MEMBERS", Some(list))], &[]) else {
            println!("skipped: no bash");
            return;
        };
        assert_eq!(
            run.calls,
            vec![show("a@fabrikam.example"), show("b@fabrikam.example"), show("c@fabrikam.example")],
            "{}",
            run.stderr
        );
        assert_eq!(run.code, 0, "{}", run.stderr);
    }

    #[test]
    fn a_loop_survives_a_command_that_reads_stdin() {
        let eats = |path: &'static str| Reply { path, stdout: "", reads_stdin: true, prints_env: false };
        let rb_ = setup();
        let replies = [create(), members(), eats("pac admin assign-user")];
        let env = [("RB_NAME", Some("c2-sandbox")), ("RB_GROUP", Some("team-c2"))];
        match run_flow_bash(&text(&rb_, Target::Bash), &env, &replies) {
            Some(run) => assert_eq!(run.calls, setup_calls(), "bash: {}", run.stderr),
            None => println!("skipped: bash with jq not found (winget install jqlang.jq)"),
        }
        match run_flow_ps(&text(&rb_, Target::PowerShell), "-name c2-sandbox -group team-c2", &[], &replies) {
            Some(run) => assert_eq!(run.calls, setup_calls(), "PowerShell: {}", run.stderr),
            None => println!("skipped: no PowerShell"),
        }
        // The same in a bash loop that needs no jq.
        let list = "a@fabrikam.example\nb@fabrikam.example\nc@fabrikam.example\n";
        let Some(run) = run_stub_bash(&text(&rb(LOOP_ONLY), Target::Bash), &[("RB_MEMBERS", Some(list))], &[eats("az ad user show")])
        else {
            println!("skipped: no bash");
            return;
        };
        assert_eq!(run.calls, vec![show("a@fabrikam.example"), show("b@fabrikam.example"), show("c@fabrikam.example")]);
    }

    #[test]
    fn json_after_a_banner_is_still_read() {
        let banner = Reply {
            path: "pac admin create",
            stdout: concat!(
                "Connected as avery@fabrikam.example\n",
                include_str!("../../../../tests/fixtures/runbooks/outputs/pac-admin-create.json")
            ),
            reads_stdin: false,
            prints_env: false,
        };
        let rb_ = setup();
        let env = [("RB_NAME", Some("c2-sandbox")), ("RB_GROUP", Some("team-c2"))];
        match run_flow_bash(&text(&rb_, Target::Bash), &env, &[banner, members()]) {
            Some(run) => check_setup_run("bash", &run),
            None => println!("skipped: bash with jq not found (winget install jqlang.jq)"),
        }
        match run_flow_ps(&text(&rb_, Target::PowerShell), "-name c2-sandbox -group team-c2", &[], &[banner, members()]) {
            Some(run) => check_setup_run("PowerShell", &run),
            None => println!("skipped: no PowerShell"),
        }
    }

    /// Step 1 keeps a members field into `upn` (one value, or a list), and step 2 uses it.
    fn one_member(list: bool) -> RunbookFile {
        let (flag, step2) = if list {
            (", list: true", "    forEach: upn\n")
        } else {
            ("", "")
        };
        rb(&format!(
            concat!(
                "name: One member\nvariables:\n  group: {{ label: Group }}\n  upn: {{ label: Member{} }}\nsteps:\n",
                "  - title: List the group's members\n",
                "    argv: [\"az\", \"ad\", \"group\", \"member\", \"list\", \"--group\", \"${{group}}\", \"-o\", \"json\"]\n",
                "    keep:\n      upn: userPrincipalName\n",
                "  - title: Show the member\n    argv: [\"az\", \"ad\", \"user\", \"show\", \"--id\", \"${{upn}}\"]\n{}",
            ),
            flag, step2
        ))
    }

    #[test]
    fn ambiguous_and_missing_fields_stop_the_script() {
        let list_call = v(&["az", "ad", "group", "member", "list", "--group", "team-c2", "-o", "json"]);
        let empty = Reply { path: "az ad group member list", stdout: "[]", reads_stdin: false, prints_env: false };
        let not_one = Reply { path: "az ad group member list", stdout: "{\"userPrincipalName\": {\"a\": 1}}", reads_stdin: false, prints_env: false };
        let blank =
            Reply { path: "az ad group member list", stdout: "[{\"userPrincipalName\": \"  \"}]", reads_stdin: false, prints_env: false };
        let cases = [
            (false, members(), "Step 1: expected one userPrincipalName, found 4.\n"),
            (false, empty, "Step 1: expected one userPrincipalName, found none.\n"),
            (false, not_one, "Step 1: userPrincipalName is not a single value.\n"),
            (true, empty, "Step 1: found no userPrincipalName values.\n"),
            // A whitespace-only value counts as empty after trimming, in jq as in PowerShell.
            (true, blank, "Step 1: found no userPrincipalName values.\n"),
        ];
        for (list, reply, want) in cases {
            let rb_ = one_member(list);
            let check = |shell: &str, run: FlowRun| {
                assert_eq!(err(&run), want, "{shell}");
                assert_ne!(run.code, 0, "{shell}");
                assert_eq!(run.calls, vec![list_call.clone()], "{shell}: no later step may run");
            };
            match run_flow_bash(&text(&rb_, Target::Bash), &[("RB_GROUP", Some("team-c2"))], &[reply]) {
                Some(run) => check("bash", run),
                None => println!("skipped: bash with jq not found (winget install jqlang.jq)"),
            }
            match run_flow_ps(&text(&rb_, Target::PowerShell), "-group team-c2", &[], &[reply]) {
                Some(run) => check("PowerShell", run),
                None => println!("skipped: no PowerShell"),
            }
        }
    }

    const SP: &str = concat!(
        "name: Sign in as a new service principal\nvariables:\n  sp_name: { label: Name }\n",
        "  app_id: { label: App ID }\n  sp_password: { label: Password, secret: true }\nsteps:\n",
        "  - title: Create the service principal\n",
        "    argv: [\"az\", \"ad\", \"sp\", \"create-for-rbac\", \"--name\", \"${sp_name}\", \"-o\", \"json\"]\n",
        "    keep:\n      app_id: appId\n      sp_password: password\n",
        "  - title: Sign in as it\n",
        "    argv: [\"az\", \"login\", \"--service-principal\", \"--username\", \"${app_id}\", \"--password\", \"${sp_password}\", \"--tenant\", \"contoso.example\"]\n",
    );

    #[test]
    fn a_kept_secret_is_never_echoed_or_read_from_the_environment() {
        let sp = rb(SP);
        let reply = [Reply { path: "az ad sp create-for-rbac", stdout: SP_JSON, reads_stdin: false, prints_env: false }];
        let want = vec![
            v(&["az", "ad", "sp", "create-for-rbac", "--name", "bridge-e2e", "-o", "json"]),
            v(&[
                "az",
                "login",
                "--service-principal",
                "--username",
                "11111111-2222-4333-8444-555555555555",
                "--password",
                "Fake-Pw-c2e2e-NotReal",
                "--tenant",
                "contoso.example",
            ]),
        ];
        let bash = text(&sp, Target::Bash);
        assert!(!bash.contains("RB_SP_PASSWORD:-") && !bash.contains("RB_APP_ID:-"), "{bash}");
        assert!(!bash.contains("printf '%s\\n' \"$rb_out\"\n"), "step 1 keeps a secret, so its output is never printed: {bash}");
        assert!(bash.contains("unset RB_APP_ID RB_SP_PASSWORD\n"), "{bash}");
        let ps = text(&sp, Target::PowerShell);
        assert!(!ps.contains("$env:RB_SP_PASSWORD") && !ps.contains("$env:RB_APP_ID"), "{ps}");
        assert!(!ps.contains("$sp_password,") && !ps.contains("[string]$app_id"), "kept variables are not parameters: {ps}");
        assert!(!ps.contains("Out-Host") && !ps.contains("Read-Host"), "{ps}");
        // Ambient values under every name the script could read must never be used.
        let env = [("RB_SP_PASSWORD", Some("from-env")), ("RB_APP_ID", Some("from-env")), ("SP_PASSWORD", Some("from-env"))];
        let check = |shell: &str, run: FlowRun| {
            assert_eq!(run.calls, want, "{shell}: {}", run.stderr);
            assert_eq!(run.code, 0, "{shell}: {}", run.stderr);
            assert!(!run.stdout.contains("Fake-Pw") && !run.stderr.contains("Fake-Pw"), "{shell}: {}", run.stdout);
        };
        let bash_env = [&env[..], &[("RB_SP_NAME", Some("bridge-e2e"))]].concat();
        match run_flow_bash(&bash, &bash_env, &reply) {
            Some(run) => check("bash", run),
            None => println!("skipped: bash with jq not found (winget install jqlang.jq)"),
        }
        match run_flow_ps(&ps, "-sp_name bridge-e2e", &env, &reply) {
            Some(run) => check("PowerShell", run),
            None => println!("skipped: no PowerShell"),
        }
    }

    #[test]
    fn bash_without_jq_says_how_to_install_it() {
        let script = format!(
            "command(){{ [ \"${{2:-}}\" = jq ] && return 1; builtin command \"$@\"; }}\n{}",
            text(&setup(), Target::Bash)
        );
        let env = [("RB_NAME", Some("c2-sandbox")), ("RB_GROUP", Some("team-c2"))];
        let Some(run) = run_stub_bash(&script, &env, &[create(), members()]) else {
            println!("skipped: no bash");
            return;
        };
        assert!(run.calls.is_empty(), "{:?}", run.calls);
        assert_eq!(run.code, 1);
        assert_eq!(err(&run), JQ_MSG);
    }

    /// Checks a run that must stop with `want` on stderr after exactly `calls`. The refusal never
    /// repeats the value (`hidden`); a non-secret step's own output on stdout may still hold it.
    fn stopped(shell: &str, run: &FlowRun, calls: &[Vec<String>], want: &str, hidden: &str) {
        assert_eq!(err(run), want, "{shell}");
        assert_ne!(run.code, 0, "{shell}");
        assert_eq!(run.calls, calls, "{shell}");
        assert!(!run.stderr.contains(hidden), "{shell}: the refusal echoed the value");
    }

    #[test]
    fn powershell_refuses_kept_values_and_items_that_cmd_would_change() {
        if !cfg!(windows) {
            println!("skipped: the cmd refusal applies on Windows only");
            return;
        }
        // A kept value from tenant data, with `&`: cmd would run what follows it.
        let amp = Reply { path: "pac admin create", stdout: "{\"EnvironmentId\": \"6a2f&calc\"}", reads_stdin: false, prints_env: false };
        let ps = text(&setup(), Target::PowerShell);
        match run_flow_ps(&ps, "-name c2-sandbox -group team-c2", &[], &[amp, members()]) {
            Some(run) => stopped(
                "kept",
                &run,
                &[create_call()],
                "Step 1: EnvironmentId contains &, which cmd would run or change.\n",
                "6a2f&calc",
            ),
            None => println!("skipped: no PowerShell"),
        }
        // `x)` closes az.cmd's IF block; a line break drops the rest of the command line with exit 0;
        // a CR is dropped. None of them is printed.
        let cases = [
            ("{\"EnvironmentId\": \"x)\"}", "Step 1: EnvironmentId contains ), which cmd would run or change.\n", "x)"),
            ("{\"EnvironmentId\": \"6a2f\\nrest\"}", "Step 1: EnvironmentId contains a line break, which cmd would run or change.\n", "rest"),
            ("{\"EnvironmentId\": \"6a2f\\rrest\"}", "Step 1: EnvironmentId contains a carriage return, which cmd would run or change.\n", "rest"),
        ];
        for (json, want, hidden) in cases {
            let reply = Reply { path: "pac admin create", stdout: json, reads_stdin: false, prints_env: false };
            match run_flow_ps(&ps, "-name c2-sandbox -group team-c2", &[], &[reply, members()]) {
                Some(run) => stopped(json, &run, &[create_call()], want, hidden),
                None => println!("skipped: no PowerShell"),
            }
        }
        // A loop item with `|` (and `&`): checked before any item runs, distinct characters in order.
        let team = text(&team(), Target::PowerShell);
        match run_flow_ps(&team, "-name c2-sandbox -members 'a@fabrikam.example','b|c&d|@fabrikam.example'", &[], &[create()]) {
            Some(run) => stopped(
                "item",
                &run,
                &[create_call()],
                "Step 2: members contains | &, which cmd would run or change.\n",
                "b|c&d|",
            ),
            None => println!("skipped: no PowerShell"),
        }
        trailing_backslash_round_trip("PowerShell", run_flow_ps);
    }

    /// `run_flow_ps` or `run_flow_ps51`.
    type RunPs = fn(&str, &str, &[(&str, Option<&str>)], &[Reply]) -> Option<FlowRun>;

    /// The legacy quoting of Windows PowerShell 5.1 (and of pwsh 7.3+ for `.cmd` files, unless the
    /// script sets `Standard`) turns the closing `\"` of `"a b\"` into an escaped quote, so the
    /// arguments after it are silently swallowed. A kept value or item with whitespace that ends in
    /// `\` is refused; one without whitespace passes through as it is.
    fn trailing_backslash_round_trip(shell: &str, run_ps: RunPs) {
        let kept = Reply { path: "pac admin create", stdout: "{\"EnvironmentId\": \"C:\\\\Program Files\\\\\"}", reads_stdin: false, prints_env: false };
        let Some(run) = run_ps(&text(&setup(), Target::PowerShell), "-name c2-sandbox -group team-c2", &[], &[kept, members()]) else {
            println!("skipped: no {shell}");
            return;
        };
        let msg = "Step 1: EnvironmentId contains a space and ends in \\, which PowerShell would pass to cmd wrongly.\n";
        stopped(shell, &run, &[create_call()], msg, "Program Files");
        let team = text(&team(), Target::PowerShell);
        let run = run_ps(&team, "-name c2-sandbox -members 'a@fabrikam.example','b c\\'", &[], &[create()]).unwrap();
        let msg = "Step 2: members contains a space and ends in \\, which PowerShell would pass to cmd wrongly.\n";
        stopped(shell, &run, &[create_call()], msg, "b c");
        // No whitespace: the value reaches the command unchanged.
        let run = run_ps(&team, "-name c2-sandbox -members 'a@fabrikam.example','b\\'", &[], &[create()]).unwrap();
        assert_eq!(run.calls, vec![create_call(), assign("a@fabrikam.example"), assign("b\\")], "{shell}: {}", run.stderr);
        assert_eq!(run.code, 0, "{shell}: {}", run.stderr);
    }

    /// The same scripts under Windows PowerShell 5.1, even where pwsh is installed (as on CI).
    #[test]
    fn windows_powershell_51_round_trips() {
        let Some(run) = run_flow_ps51(&text(&setup(), Target::PowerShell), "-name c2-sandbox -group team-c2", &[], &[create(), members()]) else {
            println!("skipped: no Windows PowerShell 5.1");
            return;
        };
        check_setup_run("PowerShell 5.1", &run);
        trailing_backslash_round_trip("PowerShell 5.1", run_flow_ps51);
        let team = text(&team(), Target::PowerShell);
        let run = run_flow_ps51(&team, "-name c2-sandbox -members ' ','  '", &[], &[create()]).unwrap();
        assert!(run.calls.is_empty(), "{:?}", run.calls);
        assert_eq!((run.code, err(&run).as_str()), (1, "Fill in Team members.\n"));
    }

    #[test]
    fn values_that_read_as_flags_are_refused() {
        // A kept value starting with '-' would reach --environment as a flag.
        let dash = Reply { path: "pac admin create", stdout: "{\"EnvironmentId\": \"-oops\"}", reads_stdin: false, prints_env: false };
        let kept_msg = "Step 1: a value for EnvironmentId starts with '-' and would read as a flag.\n";
        let env = [("RB_NAME", Some("c2-sandbox")), ("RB_GROUP", Some("team-c2"))];
        match run_flow_bash(&text(&setup(), Target::Bash), &env, &[dash, members()]) {
            Some(run) => stopped("bash kept", &run, &[create_call()], kept_msg, "-oops"),
            None => println!("skipped: bash with jq not found (winget install jqlang.jq)"),
        }
        match run_flow_ps(&text(&setup(), Target::PowerShell), "-name c2-sandbox -group team-c2", &[], &[dash, members()]) {
            Some(run) => stopped("PowerShell kept", &run, &[create_call()], kept_msg, "-oops"),
            None => println!("skipped: no PowerShell"),
        }
        // A loop item: refused before any item runs. A negative number is a value, not a flag.
        let item_msg = "Step 1: a value for members starts with '-' and would read as a flag.\n";
        let loop_only = rb(LOOP_ONLY);
        match run_flow_ps(&text(&loop_only, Target::PowerShell), "-members 'a@fabrikam.example','-b'", &[], &[]) {
            Some(run) => {
                stopped("PowerShell item", &run, &[], item_msg, "-b");
                let run = run_flow_ps(&text(&loop_only, Target::PowerShell), "-members '-5','-1.5'", &[], &[]).unwrap();
                assert_eq!(run.calls, vec![show("-5"), show("-1.5")], "{}", run.stderr);
            }
            None => println!("skipped: no PowerShell"),
        }
        let bash = text(&loop_only, Target::Bash);
        let Some(run) = run_stub_bash(&bash, &[("RB_MEMBERS", Some("a@fabrikam.example\n  -b\n"))], &[]) else {
            println!("skipped: no bash");
            return;
        };
        stopped("bash item", &run, &[], item_msg, "-b");
        let run = run_stub_bash(&bash, &[("RB_MEMBERS", Some("-5\n-1.5\n"))], &[]).unwrap();
        assert_eq!(run.calls, vec![show("-5"), show("-1.5")], "{}", run.stderr);
        // Joined to its flag, a value can't read as one, so there is no check (as in the app).
        let joined = rb(&LOOP_ONLY.replace(r#""--id", "${members}""#, r#""--id=${members}""#));
        let sh = text(&joined, Target::Bash);
        assert!(!sh.contains("would read as a flag"), "{sh}");
        let ps = text(&joined, Target::PowerShell);
        assert!(ps.contains("Assert-RbValue -At 'Step 1' -What 'members' -Value $rb_item }"), "cmd check only: {ps}");
    }

    #[test]
    fn a_kept_secret_never_reaches_a_child_environment() {
        // The caller exported RB_SP_PASSWORD. After the keep, `env` run by a later command must not see it.
        let replies = [
            Reply { path: "az ad sp create-for-rbac", stdout: SP_JSON, reads_stdin: false, prints_env: false },
            Reply { path: "az login", stdout: "", reads_stdin: false, prints_env: true },
        ];
        let env = [("RB_SP_NAME", Some("bridge-e2e")), ("RB_SP_PASSWORD", Some("from-env")), ("RB_APP_ID", Some("from-env"))];
        let Some(run) = run_flow_bash(&text(&rb(SP), Target::Bash), &env, &replies) else {
            println!("skipped: bash with jq not found (winget install jqlang.jq)");
            return;
        };
        assert_eq!(run.code, 0, "{}", run.stderr);
        assert!(run.stdout.contains("RB_SP_NAME=bridge-e2e"), "the stub printed its environment: {}", run.stdout);
        assert!(!run.stdout.contains("RB_SP_PASSWORD=") && !run.stdout.contains("RB_APP_ID="), "{}", run.stdout);
        assert!(!run.stdout.contains("Fake-Pw"));
    }

    #[test]
    fn a_loop_that_stops_on_failure_runs_every_item_then_stops() {
        let yaml = format!(
            "{}  - title: List groups\n    argv: [\"az\", \"group\", \"list\"]\n",
            LOOP_ONLY.replace("    stopOnFailure: false\n", "")
        );
        let stop = rb(&yaml);
        assert!(stop.steps[0].stop_on_failure);
        let want = vec![show("a@fabrikam.example"), show("casey@fail.example"), show("c@fabrikam.example")];
        let tail = "Step 1: 1 of 3 items failed:\ncasey@fail.example\n";
        match run_flow_ps(&text(&stop, Target::PowerShell), "-members 'a@fabrikam.example','casey@fail.example','c@fabrikam.example'", &[], &[]) {
            Some(run) => {
                assert_eq!(run.calls, want, "PowerShell: no later step runs: {}", run.stderr);
                assert_eq!(run.code, 1);
                assert!(err(&run).ends_with(tail), "{}", run.stderr);
            }
            None => println!("skipped: no PowerShell"),
        }
        let list = "a@fabrikam.example\ncasey@fail.example\nc@fabrikam.example\n";
        let Some(run) = run_stub_bash(&text(&stop, Target::Bash), &[("RB_MEMBERS", Some(list))], &[]) else {
            println!("skipped: no bash");
            return;
        };
        assert_eq!(run.calls, want, "bash: no later step runs: {}", run.stderr);
        assert_eq!(run.code, 1);
        assert!(err(&run).ends_with(tail), "{}", run.stderr);
    }

    #[test]
    fn a_powershell_list_element_with_line_breaks_is_one_item_per_line() {
        let Some(run) = run_flow_ps(
            &text(&rb(LOOP_ONLY), Target::PowerShell),
            "-members \"a@fabrikam.example`r`n  b@fabrikam.example `n\",'c@fabrikam.example'",
            &[],
            &[],
        ) else {
            println!("skipped: no PowerShell");
            return;
        };
        assert_eq!(run.calls, vec![show("a@fabrikam.example"), show("b@fabrikam.example"), show("c@fabrikam.example")], "{}", run.stderr);
        no_cr(&run);
    }

    // ---- CI exports (Task 5) ----

    fn ci_yaml(rb: &RunbookFile, t: Target) -> serde_yaml::Value {
        serde_yaml::from_str(&text(rb, t)).unwrap()
    }

    /// The `env:` map of a CI step as (name, value) pairs; each value is what `lookup` supplies.
    fn ci_env(step: &serde_yaml::Value, lookup: &[(&str, Option<&str>)]) -> Vec<(String, Option<String>)> {
        step["env"]
            .as_mapping()
            .map(|m| {
                m.iter()
                    .map(|(k, _)| {
                        let k = k.as_str().unwrap();
                        let v = lookup.iter().find(|(n, _)| *n == k).map(|(_, v)| v.map(str::to_string));
                        (k.to_string(), v.unwrap_or_else(|| panic!("no value for {k}")))
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    fn run_ci_step(step: &serde_yaml::Value, key: &str, lookup: &[(&str, Option<&str>)], replies: &[Reply]) -> Option<FlowRun> {
        let env = ci_env(step, lookup);
        let pairs: Vec<(&str, Option<&str>)> = env.iter().map(|(k, v)| (k.as_str(), v.as_deref())).collect();
        run_flow_bash(step[key].as_str().unwrap(), &pairs, replies)
    }

    fn keys(v: &serde_yaml::Value) -> Vec<String> {
        v.as_mapping().unwrap().keys().map(|k| k.as_str().unwrap().to_string()).collect()
    }

    #[test]
    fn ci_goldens_for_setup() {
        let rb = setup();
        for t in [Target::GitHubActions, Target::AzureDevOps] {
            golden_check("setup", t, &text(&rb, t));
        }
    }

    #[test]
    fn ci_exports_of_a_keep_runbook_are_one_step() {
        let rb = setup();
        let gh = ci_yaml(&rb, Target::GitHubActions);
        let steps = gh["jobs"]["run"]["steps"].as_sequence().unwrap();
        assert_eq!(steps.len(), 1);
        assert_eq!(steps[0]["name"].as_str(), Some("Set up a team environment"));
        assert!(steps[0].get("continue-on-error").is_none());
        assert_eq!(keys(&steps[0]["env"]), ["RB_NAME", "RB_GROUP"]);
        let inputs = &gh["on"]["workflow_dispatch"]["inputs"];
        assert_eq!(keys(inputs), ["name", "group"]);
        assert_eq!(inputs["name"]["description"].as_str(), Some("Environment name"));

        let ado = ci_yaml(&rb, Target::AzureDevOps);
        let steps = ado["steps"].as_sequence().unwrap();
        assert_eq!(steps.len(), 1);
        assert_eq!(steps[0]["displayName"].as_str(), Some("Set up a team environment"));
        assert!(steps[0].get("continueOnError").is_none());
        let names: Vec<_> = ado["parameters"].as_sequence().unwrap().iter().map(|p| p["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["name", "group"]);
        // The kept variable is never an input, a parameter or an env entry.
        for t in [Target::GitHubActions, Target::AzureDevOps] {
            let out = text(&rb, t);
            assert!(!out.contains("inputs.env") && !out.contains("parameters.env") && !out.contains("RB_ENV:") && !out.contains("RB_MEMBERS:"), "{out}");
        }
    }

    #[test]
    fn ci_one_step_scripts_run_end_to_end() {
        let rb = setup();
        let gh = ci_yaml(&rb, Target::GitHubActions);
        let ado = ci_yaml(&rb, Target::AzureDevOps);
        let lookup = [("RB_NAME", Some("c2-sandbox")), ("RB_GROUP", Some("team-c2"))];
        for (shell, step, key) in [("GitHub", &gh["jobs"]["run"]["steps"][0], "run"), ("Azure DevOps", &ado["steps"][0], "bash")] {
            let Some(run) = run_ci_step(step, key, &lookup, &[create(), members()]) else {
                println!("skipped: bash with jq not found");
                return;
            };
            check_setup_run(shell, &run);
        }
    }

    const CI_LOOP: &str = concat!(
        "name: Add members\nvariables:\n  members: { label: Team members, list: true }\nsteps:\n",
        "  - title: List the groups\n    argv: [\"az\", \"group\", \"list\"]\n",
        "  - title: Show the member\n    argv: [\"az\", \"ad\", \"user\", \"show\", \"--id\", \"${members}\"]\n",
        "    forEach: members\n    stopOnFailure: false\n",
    );

    #[test]
    fn ci_list_inputs_are_comma_separated() {
        let rb = rb(CI_LOOP);
        let gh = ci_yaml(&rb, Target::GitHubActions);
        let ado = ci_yaml(&rb, Target::AzureDevOps);
        // No keep: the per-step layout stays.
        assert_eq!(gh["jobs"]["run"]["steps"].as_sequence().unwrap().len(), 2);
        assert_eq!(ado["steps"].as_sequence().unwrap().len(), 2);
        assert_eq!(gh["on"]["workflow_dispatch"]["inputs"]["members"]["description"].as_str(), Some("Team members (comma-separated)"));
        assert_eq!(ado["parameters"][0]["displayName"].as_str(), Some("Team members (comma-separated)"));
        let two = vec![show("a@fabrikam.example"), show("b@fabrikam.example")];
        let cases = [(" a@fabrikam.example, ,b@fabrikam.example ", &two), ("a@fabrikam.example,\r\nb@fabrikam.example\r", &two)];
        for (members, want) in cases {
            for (shell, step, key) in [("GitHub", &gh["jobs"]["run"]["steps"][1], "run"), ("Azure DevOps", &ado["steps"][1], "bash")] {
                let Some(run) = run_ci_step(step, key, &[("RB_MEMBERS", Some(members))], &[]) else {
                    println!("skipped: no bash");
                    return;
                };
                assert_eq!(&run.calls, want, "{shell}: {}", run.stderr);
                assert_eq!(run.code, 0, "{shell}: {}", run.stderr);
                no_cr(&run);
            }
        }
        // F14: failed items turn the step's exit status non-zero, so the step is red.
        for (shell, step, key) in [("GitHub", &gh["jobs"]["run"]["steps"][1], "run"), ("Azure DevOps", &ado["steps"][1], "bash")] {
            let Some(run) = run_ci_step(step, key, &[("RB_MEMBERS", Some("a@fabrikam.example,casey@fail.example"))], &[]) else {
                println!("skipped: no bash");
                return;
            };
            assert_eq!(run.calls, vec![show("a@fabrikam.example"), show("casey@fail.example")], "{shell}");
            assert_eq!(run.code, 1, "{shell}");
            assert!(err(&run).ends_with("Step 2: 1 of 2 items failed:\ncasey@fail.example\n"), "{shell}: {}", run.stderr);
        }
    }

    #[test]
    fn ado_scripts_contain_no_macro_syntax() {
        let macro_like = regex::Regex::new(r"\$\([A-Za-z0-9_.]").unwrap();
        for rb in [setup(), rb(CI_LOOP), rb(CI_SECRET)] {
            let t = text(&rb, Target::AzureDevOps);
            let doc: serde_yaml::Value = serde_yaml::from_str(&t).unwrap();
            for step in doc["steps"].as_sequence().unwrap() {
                let script = step["bash"].as_str().unwrap();
                assert!(!macro_like.is_match(script), "{script}");
                assert!(!script.contains("${{") && !script.contains("$["), "{script}");
            }
            // The only `$(name)` left is a secret's own env entry.
            let outside = t.lines().filter(|l| macro_like.is_match(l)).all(|l| l.trim_start() == "RB_PW: $(RB_PW)");
            assert!(outside, "{t}");
        }
    }

    const CI_SECRET: &str = concat!(
        "name: Keep and reset\nvariables:\n  name: { label: Environment name }\n  env: { label: Environment }\n  pw: { label: Admin password, secret: true }\n",
        "steps:\n",
        "  - title: Create the environment\n    argv: [\"pac\", \"admin\", \"create\", \"--name\", \"${name}\", \"--json\"]\n    keep:\n      env: EnvironmentId\n",
        "  - title: Reset the password\n    argv: [\"az\", \"vm\", \"user\", \"update\", \"--password\", \"${pw}\", \"--name\", \"${env}\"]\n",
    );

    #[test]
    fn a_typed_secret_keeps_its_guard_in_the_one_step_layout() {
        let rb = rb(CI_SECRET);
        let gh = ci_yaml(&rb, Target::GitHubActions);
        let ado = ci_yaml(&rb, Target::AzureDevOps);
        assert_eq!(gh["jobs"]["run"]["steps"].as_sequence().unwrap().len(), 1);
        let gh_msg = "Add a repository secret named RB_PW (Admin password). The step stopped before running its command.\n";
        let ado_msg = "Add a secret pipeline variable named RB_PW (Admin password). The step stopped before running its command.\n";
        for (step, key, msg, values) in [
            (&gh["jobs"]["run"]["steps"][0], "run", gh_msg, vec![None, Some("")]),
            (&ado["steps"][0], "bash", ado_msg, vec![None, Some(""), Some("$(RB_PW)")]),
        ] {
            for pw in values {
                let lookup = [("RB_NAME", Some("c2-sandbox")), ("RB_PW", pw)];
                let Some(run) = run_ci_step(step, key, &lookup, &[create()]) else {
                    println!("skipped: bash with jq not found");
                    return;
                };
                assert!(run.calls.is_empty(), "{pw:?}: the guard runs before any command: {:?}", run.calls);
                assert_eq!(run.code, 1, "{pw:?}");
                assert_eq!(run.stderr, msg, "{pw:?}");
            }
        }
        // A supplied secret passes the guard and reaches the second step only as an argument.
        let step = &gh["jobs"]["run"]["steps"][0];
        let Some(run) = run_ci_step(step, "run", &[("RB_NAME", Some("c2-sandbox")), ("RB_PW", Some("p@ss"))], &[create()]) else {
            println!("skipped: bash with jq not found");
            return;
        };
        assert_eq!(run.code, 0, "{}", run.stderr);
        assert_eq!(run.calls[1], v(&["az", "vm", "user", "update", "--password", "p@ss", "--name", ENV_ID]));
        assert!(!run.stdout.contains("p@ss"));
    }

    #[test]
    fn a_kept_secret_has_no_guard_in_the_ci_one_step_layout() {
        let sp = rb(SP);
        let reply = [Reply { path: "az ad sp create-for-rbac", stdout: SP_JSON, reads_stdin: false, prints_env: false }];
        for t in [Target::GitHubActions, Target::AzureDevOps] {
            let doc = ci_yaml(&sp, t);
            let (step, key) = if t == Target::GitHubActions { (doc["jobs"]["run"]["steps"][0].clone(), "run") } else { (doc["steps"][0].clone(), "bash") };
            assert_eq!(keys(&step["env"]), ["RB_SP_NAME"], "{t:?}");
            let Some(run) = run_ci_step(&step, key, &[("RB_SP_NAME", Some("bridge-e2e"))], &reply) else {
                println!("skipped: bash with jq not found");
                return;
            };
            assert_eq!(run.code, 0, "{t:?}: {}", run.stderr);
            assert_eq!(run.calls.len(), 2, "{t:?}: {:?}", run.calls);
            assert_eq!(run.calls[1][5..7], v(&["--password", "Fake-Pw-c2e2e-NotReal"]), "{t:?}");
            assert!(!run.stdout.contains("Fake-Pw") && !run.stderr.contains("Fake-Pw"), "{t:?}: the password leaked");
        }
    }

    #[test]
    fn a_failed_step_that_continues_still_turns_the_ci_job_red() {
        let rb = rb(concat!(
            "name: Keep then tolerate\nvariables:\n  name: { label: Environment name }\n  env: { label: Environment }\nsteps:\n",
            "  - title: Create the environment\n    argv: [\"pac\", \"admin\", \"create\", \"--name\", \"${name}\", \"--json\"]\n    keep:\n      env: EnvironmentId\n",
            "  - title: Tidy up\n    argv: [\"az\", \"ad\", \"user\", \"show\", \"--id\", \"casey@fail.example\"]\n    stopOnFailure: false\n",
            "  - title: Show it\n    argv: [\"az\", \"ad\", \"user\", \"show\", \"--id\", \"${env}\"]\n",
        ));
        for t in [Target::GitHubActions, Target::AzureDevOps] {
            let doc = ci_yaml(&rb, t);
            let (step, key) = if t == Target::GitHubActions { (doc["jobs"]["run"]["steps"][0].clone(), "run") } else { (doc["steps"][0].clone(), "bash") };
            let Some(run) = run_ci_step(&step, key, &[("RB_NAME", Some("c2-sandbox"))], &[create()]) else {
                println!("skipped: bash with jq not found");
                return;
            };
            assert_eq!(run.calls, vec![v(&["pac", "admin", "create", "--name", "c2-sandbox", "--json"]), show("casey@fail.example"), show(ENV_ID)], "{t:?}: {}", run.stderr);
            assert_eq!(run.code, 1, "{t:?}");
            assert!(err(&run).ends_with("Step 2 failed; continuing.\n"), "{t:?}: {}", run.stderr);
        }
    }

    /// A typed list with no items after trimming stops the script with the app's own message, in
    /// every export and both CI layouts, before any command runs.
    #[test]
    fn a_blank_typed_list_is_refused_in_every_export() {
        const FILL: &str = "Fill in Team members.\n";
        let refused = |shell: &str, run: FlowRun| {
            assert!(run.calls.is_empty(), "{shell}: {:?}", run.calls);
            assert_eq!(run.code, 1, "{shell}: {}", run.stderr);
            assert_eq!(err(&run), FILL, "{shell}");
        };
        // CI, per-step layout (no keep): the comma-separated input holds no item.
        let ci = rb(CI_LOOP);
        let gh = ci_yaml(&ci, Target::GitHubActions);
        let ado = ci_yaml(&ci, Target::AzureDevOps);
        for (shell, step, key) in [("GitHub", &gh["jobs"]["run"]["steps"][1], "run"), ("Azure DevOps", &ado["steps"][1], "bash")] {
            for members in [" , ", ",", " \r\n "] {
                match run_ci_step(step, key, &[("RB_MEMBERS", Some(members))], &[]) {
                    Some(run) => refused(shell, run),
                    None => println!("skipped: no bash"),
                }
            }
        }
        // CI, one-step layout (keep): refused before step 1 runs.
        let team = team();
        let gh = ci_yaml(&team, Target::GitHubActions);
        let ado = ci_yaml(&team, Target::AzureDevOps);
        for (shell, step, key) in [("GitHub", &gh["jobs"]["run"]["steps"][0], "run"), ("Azure DevOps", &ado["steps"][0], "bash")] {
            match run_ci_step(step, key, &[("RB_NAME", Some("c2-sandbox")), ("RB_MEMBERS", Some(" , "))], &[create()]) {
                Some(run) => refused(shell, run),
                None => println!("skipped: bash with jq not found"),
            }
        }
        // bash: blank lines, spaces and a CRLF.
        if let Some(run) = run_stub_bash(&text(&rb(LOOP_ONLY), Target::Bash), &[("RB_MEMBERS", Some("  \r\n \n\t"))], &[]) {
            refused("bash", run);
        }
        match run_flow_bash(&text(&team, Target::Bash), &[("RB_NAME", Some("c2-sandbox")), ("RB_MEMBERS", Some(" \n "))], &[create()]) {
            Some(run) => refused("bash with keep", run),
            None => println!("skipped: bash with jq not found"),
        }
        // PowerShell: Mandatory accepts whitespace-only elements, so the script checks.
        match run_flow_ps(&text(&rb(LOOP_ONLY), Target::PowerShell), "-members ' ',\"`r`n \"", &[], &[]) {
            Some(run) => refused("PowerShell", run),
            None => println!("skipped: no PowerShell"),
        }
    }
}
