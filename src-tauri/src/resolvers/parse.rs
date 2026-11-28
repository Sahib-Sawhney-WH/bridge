//! Turns a resolver command's stdout into options. Pure; output is never logged or stored.
use std::collections::HashSet;

use serde::Serialize;
use serde_json::Value;

pub const MAX_OPTIONS: usize = 2000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ParseMode {
    Json,
    Table,
    Lines,
}

impl ParseMode {
    pub fn from_name(name: &str) -> Option<ParseMode> {
        match name {
            "json" => Some(ParseMode::Json),
            "table" => Some(ParseMode::Table),
            "lines" => Some(ParseMode::Lines),
            _ => None,
        }
    }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ResolverOption {
    pub value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

type Raw = Vec<(String, Option<String>)>;

/// `value`/`label` are dot paths (json) or column headers (table); lines ignores both.
/// The `Err` text is shown to the user after "Couldn't load: ".
pub fn parse(mode: ParseMode, value: Option<&str>, label: Option<&str>, text: &str) -> Result<Vec<ResolverOption>, String> {
    let raw = match mode {
        ParseMode::Json => json(value.unwrap_or_default(), label, text)?,
        ParseMode::Table => table(value.unwrap_or_default(), label, text)?,
        ParseMode::Lines => lines(text),
    };
    Ok(finish(raw))
}

/// De-duplicates by value, drops empty values and labels equal to their value, caps the count.
fn finish(raw: Raw) -> Vec<ResolverOption> {
    let mut seen = HashSet::new();
    raw.into_iter()
        .filter(|(v, _)| !v.is_empty() && seen.insert(v.clone()))
        .map(|(value, label)| {
            let label = label.filter(|l| !l.is_empty() && *l != value);
            ResolverOption { value, label }
        })
        .take(MAX_OPTIONS)
        .collect()
}

fn json(value: &str, label: Option<&str>, text: &str) -> Result<Raw, String> {
    let not_a_list = || "The output wasn't a JSON list.".to_string();
    let parsed: Value = serde_json::from_str(text.trim_start_matches('\u{feff}').trim()).map_err(|_| not_a_list())?;
    // Accept either a top-level JSON array (`az`, `azd`) or a Kubernetes list wrapper `{"items": [...]}`.
    let items: &[Value] = match &parsed {
        Value::Array(arr) => arr,
        Value::Object(obj) => obj.get("items").and_then(Value::as_array).ok_or_else(not_a_list)?,
        _ => return Err(not_a_list()),
    };
    Ok(items
        .iter()
        .filter_map(|item| {
            let v = scalar(at(item, value)?)?;
            Some((v, label.and_then(|l| at(item, l)).and_then(scalar)))
        })
        .collect())
}

/// Walks object keys only ("properties.name").
fn at<'a>(item: &'a Value, path: &str) -> Option<&'a Value> {
    path.split('.').try_fold(item, |v, key| v.get(key))
}

fn scalar(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.trim().to_string()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn table(value: &str, label: Option<&str>, text: &str) -> Result<Raw, String> {
    // Character indices throughout: pac pads columns by characters, so byte offsets drift
    // after any non-ASCII cell.
    let rows: Vec<Vec<char>> = text.lines().map(|l| l.chars().collect()).collect();
    let Some((h, value_at)) = rows.iter().enumerate().find_map(|(i, r)| header_at(r, value).map(|at| (i, at))) else {
        return Err(format!("The output has no \"{value}\" column."));
    };
    let header = &rows[h];
    let label_at = label.and_then(|l| header_at(header, l));
    let starts = column_starts(header, &[Some(value_at), label_at]);
    let cell = |row: &[char], at: usize| -> String {
        let end = starts.iter().copied().find(|&s| s > at).unwrap_or(usize::MAX).min(row.len());
        if at >= end {
            return String::new();
        }
        row[at..end].iter().collect::<String>().trim().to_string()
    };
    let mut out = Raw::new();
    for row in &rows[h + 1..] {
        if row.iter().all(|c| c.is_whitespace()) {
            if out.is_empty() {
                continue;
            }
            break;
        }
        if row.iter().all(|&c| matches!(c, '-' | '=' | ' ' | '\t')) {
            continue;
        }
        out.push((cell(row, value_at), label_at.map(|at| cell(row, at))));
    }
    Ok(out)
}

/// Where `name` sits in `line` as a whole header: preceded by the line start or a space, and
/// followed by the line end or two spaces. Case-insensitive.
fn header_at(line: &[char], name: &str) -> Option<usize> {
    let name: Vec<char> = name.chars().collect();
    if name.is_empty() || name.len() > line.len() {
        return None;
    }
    (0..=line.len() - name.len()).find(|&i| {
        let same = line[i..i + name.len()].iter().zip(&name).all(|(a, b)| a.to_lowercase().eq(b.to_lowercase()));
        let before = i == 0 || line[i - 1] == ' ';
        let after = &line[i + name.len()..];
        same && before && (after.iter().all(|c| *c == ' ') || after.starts_with(&[' ', ' ']))
    })
}

/// Every column start: a word after the line start or a gap of two or more spaces, plus the
/// named headers (which may follow a single space, as in pac's "Active Environment").
fn column_starts(header: &[char], named: &[Option<usize>]) -> Vec<usize> {
    let mut starts: Vec<usize> = named.iter().flatten().copied().collect();
    for i in 0..header.len() {
        let word = header[i] != ' ';
        let after_gap = i == 0 || (i >= 2 && header[i - 1] == ' ' && header[i - 2] == ' ');
        if word && after_gap {
            starts.push(i);
        }
    }
    starts.sort_unstable();
    starts.dedup();
    starts
}

fn lines(text: &str) -> Raw {
    text.lines().map(str::trim).filter(|l| !l.is_empty()).map(|l| (l.to_string(), None)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::fixtures_dir;

    fn values(options: &[ResolverOption]) -> Vec<&str> {
        options.iter().map(|o| o.value.as_str()).collect()
    }

    #[test]
    fn json_values_from_the_group_list_fixture() {
        let text = std::fs::read_to_string(fixtures_dir().join("resolvers").join("az-group-list.json")).unwrap();
        let options = parse(ParseMode::Json, Some("name"), None, &text).unwrap();
        assert_eq!(values(&options), ["rg-northwind-prod", "rg-northwind-dev", "rg-contoso-shared"]);
        assert!(options.iter().all(|o| o.label.is_none()));
    }

    #[test]
    fn json_dot_paths_labels_and_scalars() {
        let text = r#"[
            {"name": "eastus", "displayName": "East US", "metadata": {"regionType": "Physical"}},
            {"name": "x", "displayName": "x"},
            {"metadata": {}},
            {"name": 5},
            {"name": "eastus", "displayName": "Duplicate"},
            {"name": {"nested": true}}
        ]"#;
        let options = parse(ParseMode::Json, Some("name"), Some("displayName"), text).unwrap();
        assert_eq!(
            options,
            vec![
                ResolverOption { value: "eastus".into(), label: Some("East US".into()) },
                ResolverOption { value: "x".into(), label: None },
                ResolverOption { value: "5".into(), label: None },
            ]
        );
        let nested = parse(ParseMode::Json, Some("metadata.regionType"), None, text).unwrap();
        assert_eq!(values(&nested), ["Physical"]);
    }

    #[test]
    fn kubectl_list_object_unwraps_items_array() {
        let text = std::fs::read_to_string(fixtures_dir().join("resolvers").join("kubectl-ns-list.json")).unwrap();
        let got = parse(ParseMode::Json, Some("metadata.name"), None, &text).unwrap();
        let names: Vec<&str> = got.iter().map(|o| o.value.as_str()).collect();
        assert_eq!(names, vec!["default", "kube-system", "apps"]);

        let azd = std::fs::read_to_string(fixtures_dir().join("resolvers").join("azd-env-list.json")).unwrap();
        let envs = parse(ParseMode::Json, Some("Name"), None, &azd).unwrap();
        let names: Vec<&str> = envs.iter().map(|o| o.value.as_str()).collect();
        assert_eq!(names, vec!["dev", "prod"]);
    }

    #[test]
    fn json_that_is_not_a_list_is_an_error() {
        let err = "The output wasn't a JSON list.";
        assert_eq!(parse(ParseMode::Json, Some("name"), None, r#"{"name": "a"}"#).unwrap_err(), err);
        assert_eq!(parse(ParseMode::Json, Some("name"), None, "fake-run keyvault list -o json").unwrap_err(), err);
        assert_eq!(parse(ParseMode::Json, Some("name"), None, "\u{feff}[]").unwrap(), vec![]);
    }

    #[test]
    fn table_columns_from_the_pac_admin_fixture() {
        let text = std::fs::read_to_string(fixtures_dir().join("contexts").join("pac-admin-list.txt")).unwrap();
        let options = parse(ParseMode::Table, Some("Environment Url"), Some("Environment"), &text).unwrap();
        assert_eq!(
            values(&options),
            [
                "https://northwind.crm.dynamics.com/",
                "https://northwind-prod.crm.dynamics.com/",
                "https://northwind-dev.crm.dynamics.com/"
            ]
        );
        // "Active Environment" is two columns: "Environment" is a named header, so it starts its own.
        assert_eq!(options[1].label.as_deref(), Some("Northwind Prod"));
        // Headers match case-insensitively.
        assert_eq!(parse(ParseMode::Table, Some("ENVIRONMENT URL"), None, &text).unwrap().len(), 3);
    }

    #[test]
    fn table_offsets_are_characters_not_bytes() {
        // `{:<w}` pads by chars, exactly as pac aligns its columns.
        let row = |a: &str, b: &str, c: &str| format!("{a:<8}{b:<22}{c:<44}unique");
        let text = [
            "Connected as someone@contoso.com".to_string(),
            String::new(),
            row("Active", "Display Name", "Environment URL"),
            row("*", "Café Ünïcode 東京", "https://cafe.crm.dynamics.com/"),
            row("", "", "https://nolabel.crm.dynamics.com/"),
            row("", "Plain", "https://plain.crm.dynamics.com/"),
            String::new(),
            "Some footer the CLI prints".to_string(),
        ]
        .join("\n");
        let options = parse(ParseMode::Table, Some("Environment URL"), Some("Display Name"), &text).unwrap();
        assert_eq!(
            options,
            vec![
                ResolverOption { value: "https://cafe.crm.dynamics.com/".into(), label: Some("Café Ünïcode 東京".into()) },
                ResolverOption { value: "https://nolabel.crm.dynamics.com/".into(), label: None },
                ResolverOption { value: "https://plain.crm.dynamics.com/".into(), label: Some("Plain".into()) },
            ]
        );
    }

    #[test]
    fn table_skips_separators_and_tolerates_a_missing_label_column() {
        let text = "Name    Url\n----    ---\nalpha   https://a/\n";
        let options = parse(ParseMode::Table, Some("Url"), Some("Display Name"), text).unwrap();
        assert_eq!(values(&options), ["https://a/"]);
        assert!(options[0].label.is_none());
    }

    #[test]
    fn table_without_the_value_column_is_an_error() {
        assert_eq!(
            parse(ParseMode::Table, Some("Environment URL"), None, "Error: not signed in").unwrap_err(),
            "The output has no \"Environment URL\" column."
        );
    }

    #[test]
    fn lines_are_trimmed_non_empty_and_unique() {
        let options = parse(ParseMode::Lines, None, Some("ignored"), "  ctx-a \n\nctx-b\nctx-a\n").unwrap();
        assert_eq!(values(&options), ["ctx-a", "ctx-b"]);
        assert!(options.iter().all(|o| o.label.is_none()));
    }

    #[test]
    fn options_are_capped() {
        let text: String = (0..2500).map(|i| format!("v{i}\n")).collect();
        assert_eq!(parse(ParseMode::Lines, None, None, &text).unwrap().len(), MAX_OPTIONS);
    }

    #[test]
    fn modes_by_name() {
        assert_eq!(ParseMode::from_name("json"), Some(ParseMode::Json));
        assert_eq!(ParseMode::from_name("table"), Some(ParseMode::Table));
        assert_eq!(ParseMode::from_name("lines"), Some(ParseMode::Lines));
        assert_eq!(ParseMode::from_name("csv"), None);
    }

    #[test]
    fn option_serializes_without_an_empty_label() {
        let j = serde_json::to_value(ResolverOption { value: "a".into(), label: None }).unwrap();
        assert_eq!(j, serde_json::json!({"value": "a"}));
    }
}
