//! Project workspaces have stable native identities; closing a view never stops a crew.
use crate::project_window_route::{label, open_or_focus, route};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, Window, WindowEvent};

// Hold across lookup/build/focus so concurrent IPC calls cannot create two windows.
static OPEN_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(crate) fn owner(app: &AppHandle, project: &str) -> Option<Window> {
    app.get_window(&label(project)).or_else(|| app.get_window("main"))
}

pub(crate) fn owns(app: &AppHandle, project: &str, window: &Window) -> bool {
    owner(app, project).is_some_and(|owner| owner.label() == window.label())
}

fn focus(window: &tauri::WebviewWindow) -> Result<(), String> {
    window.unminimize().map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn project_window_focus(app: AppHandle, project: String) -> Result<bool, String> {
    let _guard = OPEN_LOCK.lock().await;
    let Some(window) = app.get_webview_window(&label(&project)) else { return Ok(false) };
    focus(&window)?;
    Ok(true)
}

#[tauri::command]
pub async fn project_window_open(app: AppHandle, project: String) -> Result<String, String> {
    if project.trim().is_empty() { return Err("Choose a project to open".into()); }
    let _guard = OPEN_LOCK.lock().await;
    let name = label(&project);
    open_or_focus(
        || app.get_webview_window(&name),
        || {
            let builder = WebviewWindowBuilder::new(&app, &name, WebviewUrl::App(route(&project).into()))
                .title(format!("{project} · Trantor")).inner_size(1280.0, 820.0);
            #[cfg(target_os = "macos")]
            let builder = builder.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true)
                .traffic_light_position(tauri::LogicalPosition::new(16.0, 23.0));
            let window = builder.build().map_err(|e| e.to_string())?;
            let browser = app.state::<crate::browser::BrowserHandle>();
            if let Err(error) = browser.0.claim_workspace(&project) {
                let _ = browser.0.release_workspace(&project);
                let _ = window.destroy();
                return Err(error.message);
            }
            crate::window_state_save::arm_window(&window.as_ref().window());
            let closer = window.clone();
            let project = project.clone();
            let closing = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    if closing.swap(true, std::sync::atomic::Ordering::SeqCst) { return; }
                    let (window, project, closing) = (closer.clone(), project.clone(), closing.clone());
                    // Native browser calls wait on AppKit, so do not block its event callback.
                    std::thread::spawn(move || {
                        let _guard = OPEN_LOCK.blocking_lock();
                        let browser = window.state::<crate::browser::BrowserHandle>();
                        let result = browser.0.release_workspace(&project)
                            .map_err(|e| e.message)
                            .and_then(|_| window.destroy().map_err(|e| e.to_string()));
                        if let Err(error) = result {
                            closing.store(false, std::sync::atomic::Ordering::SeqCst);
                            let _ = crate::changes::app_log(format!("project window close {project}: {error}"));
                        }
                    });
                }
            });
            Ok::<_, String>(window)
        },
        focus,
    )?;
    let _ = app.emit_to("main", "app://project-window-opened", &project);
    Ok(name)
}
