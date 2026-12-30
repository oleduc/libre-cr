//! Build the daemon binaries once per test process and find them.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Mutex;

/// Build workspace binary `name` and return its path, or `None` if the build failed. Built once per test process.
///
/// The path comes from Cargo's own build output. Deriving it from
/// `current_exe()` broke when Cargo moved test executables out of
/// `target/<profile>/deps`.
pub fn built_bin(name: &str) -> Option<PathBuf> {
    static BUILT: Mutex<Option<HashMap<String, Option<PathBuf>>>> = Mutex::new(None);
    // The lock is held while building, so parallel tests wait for one build.
    let mut built = BUILT.lock().unwrap_or_else(|e| e.into_inner());
    built
        .get_or_insert_with(HashMap::new)
        .entry(name.to_string())
        .or_insert_with(|| build(name))
        .clone()
}

fn build(name: &str) -> Option<PathBuf> {
    let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
    // The daemons' packages are named after them.
    let package = if name == "libre-cr" {
        "libre-cr-cli"
    } else {
        name
    };
    let out = match Command::new(&cargo)
        .args(["build", "-p", package, "--bin", name])
        .arg("--message-format=json-render-diagnostics")
        .output()
    {
        Ok(out) => out,
        Err(e) => {
            eprintln!("[build] could not spawn cargo for {name}: {e}");
            return None;
        }
    };
    if !out.status.success() {
        eprintln!(
            "[build] cargo build {name} failed:\n{}",
            String::from_utf8_lossy(&out.stderr)
        );
        return None;
    }
    let path = String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|msg| msg["reason"] == "compiler-artifact" && msg["target"]["name"] == name)
        .find_map(|msg| msg["executable"].as_str().map(PathBuf::from));
    if path.is_none() {
        eprintln!("[build] cargo reported no executable for {name}");
    }
    path
}
