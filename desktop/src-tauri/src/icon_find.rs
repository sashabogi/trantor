use std::path::Path;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use super::icon_image::{normalize, read_bounded};

const CANDIDATES: &[&str] = &[
    "src/app/icon.png", "public/icon.png", "assets/icon.png",
    "src-tauri/icons/128x128@2x.png", "src-tauri/icons/128x128.png", "src-tauri/icons/icon.png",
    "public/apple-touch-icon.png", "apple-touch-icon.png", "assets/web/apple-touch-icon.png",
    "public/logo.png", "assets/logo.png", "assets/web/logo.png", ".github/assets/logo.png",
    "public/logo.svg", "logo.svg", "logo.png", "public/favicon.png", "assets/favicon.png",
    "src/app/favicon.ico", "public/favicon.ico", "favicon.ico",
];
const SUBROOTS: &[&str] = &["apps/web", "apps/app", "web", "packages/web", "src", "desktop"];
const SKIP: &[&str] = &["vendor", "third_party", "third-party", ".build", ".swiftpm", "out", "tmp", "node_modules", "test", "tests", "__tests__", "docs", "doc", "build", "dist", "target", ".git", ".agent-bus-out", ".next", "Pods", "Carthage", "DerivedData", "checkouts", "dependencies", "fixtures", "scratch", "coverage"];

fn allowed(path: &str) -> bool {
    !path.split('/').any(|part| SKIP.contains(&part) || part == "..")
}

async fn git_files(root: &Path) -> Vec<String> {
    let mut command = tokio::process::Command::new("git");
    command.current_dir(root).args(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."]);
    for skip in SKIP { command.arg(format!(":(glob,exclude)**/{skip}/**")); }
    command.kill_on_drop(true).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
    let Ok(mut child) = command.spawn() else { return vec![] };
    let Some(stdout) = child.stdout.take() else { return vec![] };
    let result = tokio::time::timeout(Duration::from_secs(2), async {
        let mut bytes = Vec::new();
        stdout.take(4 * 1024 * 1024 + 1).read_to_end(&mut bytes).await.ok()?;
        if bytes.len() > 4 * 1024 * 1024 { return None; }
        if !child.wait().await.ok()?.success() { return None; }
        Some(bytes)
    }).await;
    // Also reap a process stopped for a timeout or output limit.
    let _ = child.kill().await;
    let _ = child.wait().await;
    match result {
        Ok(Some(bytes)) => String::from_utf8_lossy(&bytes).split('\0').filter(|p| !p.is_empty() && allowed(p)).map(str::to_owned).collect(),
        _ => vec![],
    }
}

fn roots(files: &[String]) -> Vec<String> {
    let mut roots = vec![String::new()];
    roots.extend(SUBROOTS.iter().map(|s| format!("{s}/")));
    for file in files {
        let parts: Vec<_> = file.split('/').collect();
        if (parts.len() == 2 && parts[1] == "package.json")
            || (parts.len() >= 3 && (parts[1] == "src-tauri" || parts[1].ends_with(".xcodeproj"))) {
            let root = format!("{}/", parts[0]);
            if !roots.contains(&root) { roots.push(root); }
        }
    }
    roots
}

fn appicon_plain(root: &Path, path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    if lower.contains("dark") || lower.contains("tinted") { return false; }
    let Some(parent) = Path::new(path).parent() else { return false; };
    let Some(bytes) = read_bounded(&root.join(parent).join("Contents.json")) else { return true; };
    let Ok(json) = serde_json::from_slice::<serde_json::Value>(&bytes) else { return false; };
    let filename = Path::new(path).file_name().and_then(|v| v.to_str()).unwrap_or("");
    json["images"].as_array().map(|images| images.iter().any(|image|
        image["filename"].as_str() == Some(filename) && image["appearances"].as_array().map_or(true, Vec::is_empty)
    )).unwrap_or(false)
}

fn rank(path: &str, roots: &[String]) -> Option<(usize, bool)> {
    if path == ".trantor/logo.png" { return Some((0, false)); }
    if path == ".trantor/logo.svg" { return Some((1, false)); }
    for root in roots {
        let Some(p) = path.strip_prefix(root) else { continue; };
        if ["src-tauri/icons/128x128@2x.png", "src-tauri/icons/128x128.png", "src-tauri/icons/icon.png"].contains(&p) { return Some((2, false)); }
        if p.contains("AppIcon.appiconset/") && p.ends_with(".png") { return Some((4, true)); }
        if p.ends_with(".icns") { return Some((3, true)); }
        if ["app/icon.png", "app/apple-icon.png"].contains(&p) { return Some((5, false)); }
        if p.starts_with("public/brand/") || p.starts_with("public/logos/") { return Some((6, true)); }
        if let Some(i) = CANDIDATES.iter().position(|c| *c == p) { return Some((7 + i, false)); }
    }
    None
}

pub(crate) async fn discover(root: &Path) -> Option<(Vec<u8>, String)> {
    let mut files = git_files(root).await;
    let roots = roots(&files);
    // Explicit files can be gitignored; direct probes also work before the first git init.
    for prefix in &roots {
        for file in CANDIDATES.iter().copied().chain(["app/icon.png", "app/apple-icon.png"]) {
            files.push(format!("{prefix}{file}"));
        }
    }
    files.extend([".trantor/logo.png".into(), ".trantor/logo.svg".into()]);
    files.sort(); files.dedup();
    let mut candidates: Vec<_> = files.iter().filter(|p| allowed(p)).filter_map(|p| rank(p, &roots).map(|(rank, square)| (rank, square, p))).collect();
    candidates.sort_by_key(|(rank, _, path)| (*rank, *path));
    let canonical = root.canonicalize().ok()?;
    let mut best: Option<(usize, u32, Vec<u8>, String)> = None;
    for (rank, square, path) in candidates.into_iter().take(128) {
        if best.as_ref().is_some_and(|b| rank > b.0) { break; }
        let Ok(full) = root.join(path).canonicalize() else { continue; };
        if !full.starts_with(&canonical) || (path.contains("AppIcon.appiconset/") && !appicon_plain(root, path)) { continue; }
        let Ok(Some((png, size))) = tokio::task::spawn_blocking(move || normalize(&full, square)).await else { continue; };
        if best.as_ref().map_or(true, |b| size > b.1) { best = Some((rank, size, png, path.clone())); }
    }
    best.map(|(_, _, png, path)| (png, path))
}

#[cfg(test)]
#[path = "icon_tests.rs"]
mod tests;
