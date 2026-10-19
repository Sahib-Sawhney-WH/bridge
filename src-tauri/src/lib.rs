pub mod catalog;
pub mod error;
pub mod paths;

pub fn run() {
    if let Err(err) = tauri::Builder::default().run(tauri::generate_context!()) {
        eprintln!("Bridge failed to start: {err}");
    }
}
