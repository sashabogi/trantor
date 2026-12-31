use base64::Engine;
use serde::Serialize;

#[derive(Serialize)]
pub(crate) struct ProjectLogo {
    data: String,
    hash: String,
    fingerprint: Vec<u8>,
    mode: &'static str,
    source: String,
}

fn logo(bytes: Vec<u8>, source: String, mode: &'static str) -> ProjectLogo {
    ProjectLogo { fingerprint: crate::icon_image::fingerprint(&bytes), hash: crate::icon_image::hash(&bytes), data: b64(&bytes), mode, source }
}

/// All clients receive the same bounded PNG, including for SVG and oversized source pictures.
#[tauri::command]
pub(crate) async fn project_logo(project: String) -> Option<ProjectLogo> {
    if project.is_empty() || project.contains('/') || project.contains('\\') || project.contains("..") { return None; }
    let dir = crate::project_dir(&project)?;
    let (bytes, source) = crate::icon_find::discover(&dir).await?;
    Some(logo(bytes, source, "found"))
}

// Retain the original command for older callers.
#[tauri::command]
pub(crate) async fn project_icon(project: String) -> Option<String> {
    project_logo(project).await.map(|icon| format!("data:image/png;base64,{}", icon.data))
}

#[tauri::command]
pub(crate) async fn project_logo_prepare(path: String) -> Result<ProjectLogo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = std::path::Path::new(&path);
        let (bytes, _) = crate::icon_image::normalize(path, false)
            .ok_or("Choose a PNG, JPEG, WebP, SVG, ICO or ICNS picture under 16 MB and 4096 pixels.")?;
        let source = path.file_name().and_then(|s| s.to_str()).unwrap_or("Chosen picture").to_string();
        Ok(logo(bytes, source, "chosen"))
    }).await.map_err(|e| e.to_string())?
}

pub(crate) fn b64(data: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(data)
}
