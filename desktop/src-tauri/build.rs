fn main() {
    // Ship the CLI contract from this release, rather than a manually maintained stale floor.
    println!("cargo:rerun-if-changed=../../package.json");
    let package: serde_json::Value = serde_json::from_str(include_str!("../../package.json"))
        .expect("valid CLI package.json");
    let version = package["version"].as_str().expect("CLI release version");
    println!("cargo:rustc-env=TRANTOR_CLI_MIN_VERSION={version}");
    tauri_build::build()
}
