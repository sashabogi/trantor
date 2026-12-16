// The operator supplies both a scratch pane and its live ask sidecar.
// No app startup, watcher, input or answer path is involved.
#[cfg(debug_assertions)]
fn main() -> Result<(), String> {
    let pane = std::env::var("TRANTOR_DRILL_PANE")
        .ok().filter(|s| !s.trim().is_empty()).ok_or("Set TRANTOR_DRILL_PANE")?;
    let path = std::env::var_os("TRANTOR_DRILL_SIDECAR")
        .filter(|s| !s.is_empty()).ok_or("Set TRANTOR_DRILL_SIDECAR")?;
    println!("{}", desktop_lib::probe_picker(&pane, std::path::Path::new(&path))?);
    Ok(())
}

#[cfg(not(debug_assertions))]
fn main() -> Result<(), &'static str> {
    Err("The picker probe requires a debug build.")
}
