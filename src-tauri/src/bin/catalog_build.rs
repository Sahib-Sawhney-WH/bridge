//! `pnpm catalog:build`: regenerate the bundled snapshot from the installed CLIs.
use std::path::PathBuf;

use bridge_lib::catalog::adapter::CliAdapter;
use bridge_lib::catalog::az::AzAdapter;
use bridge_lib::catalog::azd::AzdAdapter;
use bridge_lib::catalog::cache::{self, CatalogFile};
use bridge_lib::catalog::func::FuncAdapter;
use bridge_lib::catalog::kubectl::KubectlAdapter;
use bridge_lib::catalog::overlay;
use bridge_lib::catalog::pac::PacAdapter;

fn main() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let out_dir = root.join("resources").join("catalog");
    let overlays = match overlay::load_dir(&root.join("..").join("catalog").join("overlays")) {
        Ok(o) => o,
        Err(e) => {
            eprintln!("Failed to load overlays: {e}");
            std::process::exit(1);
        }
    };
    let adapters: Vec<Box<dyn CliAdapter>> = vec![
        Box::new(AzAdapter::new(root.join("scripts").join("az_dump_commands.py"))),
        Box::new(PacAdapter::new()),
        Box::new(AzdAdapter::new()),
        Box::new(FuncAdapter::new()),
        Box::new(KubectlAdapter::new()),
    ];
    let mut failed = false;
    for a in adapters {
        let name = a.cli().program();
        let Some(launcher) = a.locate() else {
            eprintln!("{name}: not installed, skipped");
            continue;
        };
        let result = a.version(&launcher).and_then(|v| a.dump(&launcher, &v).map(|d| (v, d)));
        match result {
            Ok((version, mut dump)) => {
                overlay::apply(&mut dump.commands, &overlays);
                let count = dump.commands.len();
                let file = CatalogFile { cli: a.cli(), version: version.clone(), generated_at: cache::now_ms(), commands: dump.commands, skipped: dump.skipped };
                match cache::write(&out_dir, &file) {
                    Ok(p) => {
                        // Keep one snapshot per CLI in the bundle; only delete old snapshots after write succeeds.
                        if let Ok(entries) = std::fs::read_dir(&out_dir) {
                            for e in entries.flatten() {
                                let ep = e.path();
                                if ep != p && e.file_name().to_string_lossy().starts_with(&format!("{name}-")) {
                                    let _ = std::fs::remove_file(ep);
                                }
                            }
                        }
                        println!("{name} {version}: {count} commands -> {}", p.display());
                    }
                    Err(e) => {
                        eprintln!("{name}: write failed: {e}");
                        failed = true;
                    }
                }
            }
            Err(e) => {
                eprintln!("{name}: {e}");
                failed = true;
            }
        }
    }
    if failed {
        std::process::exit(1);
    }
}
