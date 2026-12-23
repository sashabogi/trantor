use crate::bounded::Bounded as _;
use std::ffi::{OsStr, OsString};
use std::path::Path;

// Captured from the release's package.json at build time; never follows a runtime checkout.
pub(crate) const MIN_VERSION: &str = env!("TRANTOR_CLI_MIN_VERSION");
const REQUIRED_FEATURES: &str = "Extensions management, provider accounts and workspace seat actions require a CLI compatible with this app";

#[derive(Debug, Eq, PartialEq)]
struct Invocation {
    program: OsString,
    prefix_args: Vec<OsString>,
}

fn node_binary() -> OsString {
    [
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
    ]
    .iter()
    .find(|path| Path::new(path).exists())
    .map_or_else(|| OsString::from("node"), OsString::from)
}

/// Resolve the app's one Trantor CLI. Production always uses the installed `trantor` on PATH.
/// Setting TRANTOR_ROOT switches every call, including the version probe and interactive login,
/// to that checkout's dispatcher. There is no per-command fallback between the two sources.
fn resolve() -> Invocation {
    resolve_from_root(std::env::var_os("TRANTOR_ROOT"))
}

fn resolve_from_root(root: Option<OsString>) -> Invocation {
    match root {
        Some(root) => Invocation {
            program: node_binary(),
            prefix_args: vec![Path::new(&root).join("bin/cli.mjs").into_os_string()],
        },
        None => Invocation {
            program: OsString::from("trantor"),
            prefix_args: Vec::new(),
        },
    }
}

pub(crate) fn command() -> std::process::Command {
    let invocation = resolve();
    let mut command = crate::identity_env::command(invocation.program);
    command
        .args(invocation.prefix_args)
        .env("PATH", crate::terminal_path());
    command
}

pub(crate) fn async_command() -> tokio::process::Command {
    let invocation = resolve();
    let mut command = crate::identity_env::async_command(invocation.program);
    command
        .args(invocation.prefix_args)
        .env("PATH", crate::terminal_path());
    command
}

fn shell_quote(word: &OsStr) -> String {
    let word = word.to_string_lossy();
    format!("'{}'", word.replace('\'', "'\\''"))
}

/// Command text for a Trantor invocation that must run inside an existing interactive pane.
pub(crate) fn shell_command(args: &[&str]) -> String {
    let invocation = resolve();
    std::iter::once(invocation.program.as_os_str())
        .chain(invocation.prefix_args.iter().map(OsString::as_os_str))
        .chain(args.iter().map(|arg| OsStr::new(arg)))
        .map(shell_quote)
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn release_version_parts(version: &str) -> Option<Vec<u64>> {
    let parts: Option<Vec<u64>> = version
        .trim()
        .trim_start_matches('v')
        .split('.')
        .map(|part| part.parse::<u64>().ok())
        .collect();
    parts.filter(|parts| parts.len() >= 3)
}

pub(crate) fn version_is_compatible(installed: &str) -> bool {
    release_version_parts(installed)
        .is_some_and(|parts| parts >= release_version_parts(MIN_VERSION).expect("valid build-time CLI version"))
}

fn installed_version(output: std::process::Output) -> Option<String> {
    if !output.status.success() {
        return None;
    }
    let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!version.is_empty()).then_some(version)
}

pub(crate) async fn version() -> Option<String> {
    let mut command = async_command();
    command.arg("--version").kill_on_drop(true);
    installed_version(tokio::time::timeout(std::time::Duration::from_secs(10), command.output()).await.ok()?.ok()?)
}

pub(crate) fn version_blocking() -> Option<String> {
    installed_version(command().arg("--version").output_within(crate::bounded::READ).ok()?)
}

pub(crate) fn incompatibility_reason(installed: Option<&str>) -> Option<String> {
    if installed.is_some_and(version_is_compatible) {
        return None;
    }
    Some(match installed {
        Some(version) => format!(
            "trantor CLI {version} is older than this app needs ({MIN_VERSION}); {REQUIRED_FEATURES}; run: npm i -g trantor@{MIN_VERSION}"
        ),
        None => format!(
            "trantor CLI is unavailable; this app needs {MIN_VERSION}; {REQUIRED_FEATURES}; run: npm i -g trantor@{MIN_VERSION}"
        ),
    })
}

pub(crate) fn require_compatible_blocking() -> Result<(), String> {
    let installed = version_blocking();
    match incompatibility_reason(installed.as_deref()) {
        Some(reason) => Err(reason),
        None => Ok(()),
    }
}

pub(crate) async fn require_compatible() -> Result<(), String> {
    let installed = version().await;
    match incompatibility_reason(installed.as_deref()) {
        Some(reason) => Err(reason),
        None => Ok(()),
    }
}

/// Settings can invoke only the schema-validated config CLI, never an arbitrary subcommand.
#[tauri::command]
pub(crate) async fn config_command(args: Vec<String>) -> Result<String, String> {
    require_compatible().await?;
    let mut cmd = async_command();
    cmd.arg("config").args(args).kill_on_drop(true);
    let output = tokio::time::timeout(std::time::Duration::from_secs(15), cmd.output())
        .await.map_err(|_| "Settings command timed out".to_string())?
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolver_uses_path_unless_the_dev_override_selects_the_checkout_for_every_call() {
        let installed = resolve_from_root(None);
        assert_eq!(installed.program, OsString::from("trantor"));
        assert!(installed.prefix_args.is_empty());

        let checkout = resolve_from_root(Some(OsString::from("/tmp/dev checkout")));
        assert_ne!(checkout.program, OsString::from("trantor"));
        assert_eq!(
            checkout.prefix_args,
            vec![OsString::from("/tmp/dev checkout/bin/cli.mjs")]
        );
    }

    #[test]
    fn every_app_trantor_call_site_uses_the_shared_resolver() {
        let surfaces = [
            ("lib.rs", include_str!("lib.rs")),
            ("provider_accounts.rs", include_str!("provider_accounts.rs")),
            ("asks.rs", include_str!("asks.rs")),
            ("herdr.rs", include_str!("herdr.rs")),
            ("genesis.rs", include_str!("genesis.rs")),
            ("terminal.rs", include_str!("terminal.rs")),
            ("extensions.rs", include_str!("extensions.rs")),
        ];
        let forbidden = [
            "identity_env::command(\"trantor\")",
            "identity_env::async_command(\"trantor\")",
            "Command::new(\"trantor\")",
            "trantor provider login {provider}",
        ];
        for (name, source) in surfaces {
            for needle in forbidden {
                assert!(
                    !source.contains(needle),
                    "{name} bypasses resolver with {needle}"
                );
            }
        }
    }

    #[test]
    fn declared_minimum_tracks_the_release_and_rejects_an_older_release() {
        let package: serde_json::Value = serde_json::from_str(include_str!("../../../package.json")).unwrap();
        assert_eq!(MIN_VERSION, package["version"].as_str().unwrap());
        let mut previous = release_version_parts(MIN_VERSION).unwrap();
        // Also works at minor/major release boundaries, where the patch is zero.
        let last_nonzero = previous.iter().rposition(|part| *part > 0).unwrap();
        previous[last_nonzero] -= 1;
        let previous = previous.iter().map(u64::to_string).collect::<Vec<_>>().join(".");
        assert!(!version_is_compatible(&previous));
        assert!(version_is_compatible(MIN_VERSION));
        assert!(version_is_compatible("99.0.0"));
        assert!(!version_is_compatible("unreadable"));
        let reason = incompatibility_reason(Some(&previous)).unwrap();
        assert!(reason.contains("Extensions management"));
        assert!(reason.contains(&format!("npm i -g trantor@{MIN_VERSION}")));
    }
}
