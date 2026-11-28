use serde::{Serialize, Serializer};

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("{0} is not installed")]
    CliMissing(String),
    #[error("{0}")]
    Process(String),
    #[error("{0}")]
    Invalid(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("This is a high-risk command in a production context. Type the {0} to confirm.")]
    ConfirmationRequired(String),
    #[error("{0}")]
    PolicyBlocked(String),
    #[error("It took longer than {0} seconds.")]
    Timeout(u64),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Yaml(#[from] serde_yaml::Error),
    #[error(transparent)]
    Db(#[from] sqlx::Error),
}

// Tauri commands send errors to the UI as plain strings.
impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

pub type AppResult<T> = Result<T, AppError>;

pub fn poisoned<T>(_: T) -> AppError {
    AppError::Process("internal state lock was poisoned".into())
}
