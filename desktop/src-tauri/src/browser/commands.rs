//! The browser Tauri commands. All async, so the webview calls they make
//! never run on the main thread they wait for.

use super::device::Device;
use super::types::*;
use super::BrowserHandle;
use tauri::{Manager, State};

type Res<T> = Result<T, String>;

fn msg<T>(r: BrowserResult<T>) -> Res<T> {
    r.map_err(|e| e.message)
}

#[tauri::command]
pub async fn browser_open(window: tauri::Window, h: State<'_, BrowserHandle>, project: String, url: Option<String>, rect: Rect) -> Res<BrowserState> {
    if !crate::project_window::owns(window.app_handle(), &project, &window) { return Ok(h.0.state(&project)); }
    msg(h.0.open(&project, url, rect))
}

#[tauri::command]
pub async fn browser_set_rect(window: tauri::Window, h: State<'_, BrowserHandle>, project: String, rect: Rect) -> Res<()> {
    if !crate::project_window::owns(window.app_handle(), &project, &window) { return Ok(()); }
    msg(h.0.set_rect(&project, rect))
}

#[tauri::command]
pub async fn browser_set_visible(window: tauri::Window, h: State<'_, BrowserHandle>, project: String, visible: bool) -> Res<()> {
    if !crate::project_window::owns(window.app_handle(), &project, &window) { return Ok(()); }
    msg(h.0.set_visible(&project, visible))
}

#[tauri::command]
pub async fn browser_navigate(h: State<'_, BrowserHandle>, project: String, url: String, page: Option<String>) -> Res<()> {
    msg(h.0.navigate(&project, &url, page.as_deref()))?;
    h.0.mark_used(&project, page.as_deref());
    Ok(())
}

/// #17679: opens a server Trantor found, unless the browser already has a page. It stays unused
/// until a person does something in it.
#[tauri::command]
pub async fn browser_open_found(h: State<'_, BrowserHandle>, project: String, url: String) -> Res<bool> {
    msg(h.0.open_if_empty(&project, &url))
}

/// #17675: true when a page of the stopped server was kept because a person used it.
#[tauri::command]
pub async fn browser_server_stopped(h: State<'_, BrowserHandle>, project: String, urls: Vec<String>) -> Res<bool> {
    msg(h.0.server_stopped(&project, &urls))
}

#[tauri::command]
pub async fn browser_back(h: State<'_, BrowserHandle>, project: String, page: Option<String>) -> Res<()> {
    h.0.mark_used(&project, page.as_deref());
    msg(h.0.back(&project, page.as_deref()))
}

#[tauri::command]
pub async fn browser_forward(h: State<'_, BrowserHandle>, project: String, page: Option<String>) -> Res<()> {
    h.0.mark_used(&project, page.as_deref());
    msg(h.0.forward(&project, page.as_deref()))
}

#[tauri::command]
pub async fn browser_reload(h: State<'_, BrowserHandle>, project: String, page: Option<String>) -> Res<()> {
    h.0.mark_used(&project, page.as_deref());
    msg(h.0.reload(&project, page.as_deref()))
}

#[tauri::command]
pub async fn browser_pop_out(h: State<'_, BrowserHandle>, project: String) -> Res<()> {
    h.0.mark_used(&project, None);
    msg(h.0.pop_out(&project))
}

/// #14561: the pop-out window's Put back button.
#[tauri::command]
pub async fn browser_put_back(h: State<'_, BrowserHandle>, project: String) -> Res<()> {
    msg(h.0.put_back_to_pane(&project))
}

/// #14561: the pop-out toolbar grows while a menu is open and shrinks back.
#[tauri::command]
pub async fn browser_bar_resize(h: State<'_, BrowserHandle>, project: String, height: f64) -> Res<()> {
    msg(h.0.set_bar_height(&project, height))
}

#[tauri::command]
pub async fn browser_state(h: State<'_, BrowserHandle>, project: String) -> Res<BrowserState> {
    Ok(h.0.state(&project))
}

#[tauri::command]
pub async fn browser_take_over(h: State<'_, BrowserHandle>, project: String) -> Res<()> {
    h.0.take_over(&project);
    Ok(())
}

#[tauri::command]
pub async fn browser_give_back(h: State<'_, BrowserHandle>, project: String) -> Res<()> {
    h.0.give_back(&project);
    Ok(())
}

/// Answers a `browser://ask`: `choice` is "once", "site" or "deny".
#[tauri::command]
pub async fn browser_answer(h: State<'_, BrowserHandle>, id: String, choice: String) -> Res<()> {
    h.0.answer(&id, &choice)
}

/// #17761: the window drew the microphone or camera question; only presses after this can allow it.
#[tauri::command]
pub async fn browser_device_shown(h: State<'_, BrowserHandle>, id: String) -> Res<()> {
    h.0.device_shown(&id);
    Ok(())
}

/// The Steps list: what agents did in this project's browser, oldest first.
#[tauri::command]
pub async fn browser_steps(h: State<'_, BrowserHandle>, project: String) -> Res<Vec<Step>> {
    Ok(h.0.steps(&project))
}

/// Makes a page and activates it; returns its id.
#[tauri::command]
pub async fn browser_new_page(h: State<'_, BrowserHandle>, project: String, url: Option<String>) -> Res<String> {
    let page = msg(h.0.create_page(&project, url.as_deref(), false, true))?;
    h.0.mark_used(&project, Some(&page));
    Ok(page)
}

#[tauri::command]
pub async fn browser_close_page(h: State<'_, BrowserHandle>, project: String, page: String) -> Res<()> {
    msg(h.0.close_page(&project, &page))
}

#[tauri::command]
pub async fn browser_select_page(h: State<'_, BrowserHandle>, project: String, page: String) -> Res<()> {
    msg(h.0.select_page(&project, &page))
}

/// `level` None resets to 1.0; the core clamps to 0.3..=3.0.
#[tauri::command]
pub async fn browser_zoom(h: State<'_, BrowserHandle>, project: String, level: Option<f64>) -> Res<()> {
    msg(h.0.zoom(&project, level))
}

#[tauri::command]
pub async fn browser_find(h: State<'_, BrowserHandle>, project: String, text: String, backwards: bool, page: Option<String>) -> Res<serde_json::Value> {
    msg(h.0.find(&project, &text, backwards, page.as_deref())).map(|found| serde_json::json!({ "found": found }))
}

#[tauri::command]
pub async fn browser_find_clear(h: State<'_, BrowserHandle>, project: String, page: Option<String>) -> Res<()> {
    msg(h.0.find_clear(&project, page.as_deref()))
}

#[tauri::command]
pub async fn browser_inspect(h: State<'_, BrowserHandle>, project: String, page: Option<String>) -> Res<()> {
    h.0.mark_used(&project, page.as_deref());
    msg(h.0.inspect(&project, page.as_deref()))
}

#[tauri::command]
pub async fn browser_set_user_agent(h: State<'_, BrowserHandle>, project: String, preset: Option<String>) -> Res<()> {
    msg(h.0.set_user_agent(&project, preset.as_deref()))
}

#[tauri::command]
pub async fn browser_emulate(h: State<'_, BrowserHandle>, project: String, device: Option<Device>) -> Res<()> {
    msg(h.0.emulate(&project, device))
}

#[tauri::command]
pub async fn browser_history(h: State<'_, BrowserHandle>, project: String) -> Res<Vec<HistoryEntry>> {
    Ok(h.0.history(&project))
}

#[tauri::command]
pub async fn browser_favorites(h: State<'_, BrowserHandle>, project: String) -> Res<Vec<Favorite>> {
    Ok(h.0.favorites(&project))
}

#[tauri::command]
pub async fn browser_favorite_toggle(h: State<'_, BrowserHandle>, project: String, url: String, title: String) -> Res<bool> {
    Ok(h.0.favorite_toggle(&project, &url, &title))
}

#[tauri::command]
pub async fn browser_permissions(h: State<'_, BrowserHandle>, project: String) -> Res<Vec<Permission>> {
    Ok(h.0.permissions(&project))
}

#[tauri::command]
pub async fn browser_permission_revoke(h: State<'_, BrowserHandle>, project: String, host: String) -> Res<()> {
    h.0.permission_revoke(&project, &host);
    Ok(())
}

/// #17761: takes back a site's microphone or camera; `page_host` names the page around an embedded site.
#[tauri::command]
pub async fn browser_device_revoke(h: State<'_, BrowserHandle>, project: String, host: String, page_host: Option<String>, device: String) -> Res<()> {
    h.0.device_revoke(&project, &host, page_host.as_deref(), &device);
    Ok(())
}

#[tauri::command]
pub async fn browser_capture_stop(h: State<'_, BrowserHandle>, project: String, page: String) -> Res<()> {
    h.0.capture_stop(&project, &page);
    Ok(())
}

#[tauri::command]
pub async fn browser_device_dismiss(h: State<'_, BrowserHandle>, project: String) -> Res<()> {
    h.0.dismiss_system_denied(&project);
    Ok(())
}

/// #17761: shows the pane where only the operator can change macOS's answer.
#[tauri::command]
pub async fn browser_device_settings(device: String) -> Res<()> {
    let pane = if device == "camera" { "Privacy_Camera" } else { "Privacy_Microphone" };
    std::process::Command::new("/usr/bin/open").arg(format!("x-apple.systempreferences:com.apple.preference.security?{pane}"))
        .status().map_err(|e| e.to_string()).map(|_| ())
}

#[tauri::command]
pub async fn browser_clear_storage(h: State<'_, BrowserHandle>, project: String) -> Res<()> {
    msg(h.0.clear_storage(&project))
}

#[tauri::command]
pub async fn browser_design_mode(h: State<'_, BrowserHandle>, project: String, page: String, action: String) -> Res<serde_json::Value> {
    msg(h.0.design_mode(&project, &page, &action))
}
