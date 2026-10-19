use std::sync::Arc;

use tauri::State;

use crate::catalog::schema::{CommandSchema, IndexEntry};
use crate::catalog::service::{CatalogService, CatalogStatus};
use crate::error::{AppError, AppResult};

pub struct AppState {
    pub catalog: Arc<CatalogService>,
}

#[tauri::command]
pub fn search_index(state: State<'_, AppState>) -> Vec<IndexEntry> {
    state.catalog.index()
}

#[tauri::command]
pub fn get_command(state: State<'_, AppState>, id: String) -> AppResult<CommandSchema> {
    state.catalog.command(&id).ok_or(AppError::NotFound(id))
}

#[tauri::command]
pub fn catalog_status(state: State<'_, AppState>) -> Vec<CatalogStatus> {
    state.catalog.statuses()
}
