use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Cli {
    Az,
    Pac,
    Azd,
    Func,
    Kubectl,
}

impl Cli {
    pub const ALL: [Cli; 5] = [Cli::Az, Cli::Pac, Cli::Azd, Cli::Func, Cli::Kubectl];

    pub fn program(&self) -> &'static str {
        match self {
            Cli::Az => "az",
            Cli::Pac => "pac",
            Cli::Azd => "azd",
            Cli::Func => "func",
            Cli::Kubectl => "kubectl",
        }
    }

    pub fn from_program(program: &str) -> Option<Cli> {
        Cli::ALL.into_iter().find(|c| c.program() == program)
    }
}

/// Ordered low to high, so the riskiest of several readings is their `max`.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Risk {
    Low,
    Medium,
    High,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Ga,
    Preview,
    Experimental,
    Deprecated,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ParamType {
    String,
    Int,
    Bool,
    Enum,
    Json,
    File,
    List,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum GeneratedFrom {
    Knack,
    Help,
    Openapi,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Example {
    pub title: String,
    pub command: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub generated_from: GeneratedFrom,
    pub cli_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overlay: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ParamSchema {
    pub name: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(rename = "type")]
    pub kind: ParamType,
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choices: Option<Vec<String>>,
    pub help: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolver: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

/// A field a command prints in its JSON result, with a friendly label. Curated by overlays only.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ResultField {
    pub name: String,
    pub label: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommandSchema {
    pub id: String,
    pub cli: Cli,
    pub path: Vec<String>,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub examples: Vec<Example>,
    pub risk: Risk,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<Status>,
    pub supports_json_output: bool,
    pub params: Vec<ParamSchema>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub result_fields: Vec<ResultField>,
    pub source: Source,
}

/// What the palette needs to search, without the heavy params.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IndexEntry {
    pub id: String,
    pub cli: Cli,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<Status>,
    pub risk: Risk,
}

impl From<&CommandSchema> for IndexEntry {
    fn from(c: &CommandSchema) -> Self {
        IndexEntry { id: c.id.clone(), cli: c.cli, summary: c.summary.clone(), status: c.status, risk: c.risk }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::fixtures_dir;

    #[test]
    fn fixture_round_trips() {
        let path = fixtures_dir().join("catalog").join("keyvault-secret-set.json");
        let text = std::fs::read_to_string(path).unwrap();
        let schema: CommandSchema = serde_json::from_str(&text).unwrap();
        assert_eq!(schema.cli, Cli::Az);
        assert_eq!(schema.params.len(), 6);
        assert_eq!(schema.params[2].secret, Some(true));
        let back: serde_json::Value = serde_json::to_value(&schema).unwrap();
        let original: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(back, original);
    }

    #[test]
    fn a_schema_with_result_fields_round_trips() {
        let text = std::fs::read_to_string(fixtures_dir().join("catalog").join("pac-admin-create.json")).unwrap();
        let schema: CommandSchema = serde_json::from_str(&text).unwrap();
        assert_eq!(schema.result_fields[0].name, "EnvironmentId");
        assert_eq!(schema.result_fields.len(), 2);
        let back: serde_json::Value = serde_json::to_value(&schema).unwrap();
        let original: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(back, original);
    }

    #[test]
    fn program_names() {
        assert_eq!(Cli::from_program("pac"), Some(Cli::Pac));
        assert_eq!(Cli::from_program("azd"), Some(Cli::Azd));
        assert_eq!(Cli::from_program("func"), Some(Cli::Func));
        assert_eq!(Cli::from_program("kubectl"), Some(Cli::Kubectl));
        assert_eq!(Cli::from_program("powershell"), None);
        assert_eq!(Cli::from_program("aws"), None);
        assert_eq!(Cli::Az.program(), "az");
        assert_eq!(Cli::Kubectl.program(), "kubectl");
    }
}
