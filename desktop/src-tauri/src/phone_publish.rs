//! Desktop-owned phone previews; the hub never connects to a dev server.
use crate::{browser::phone_capture::PhoneCapture, hub, identity, preview_probe, remote};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{atomic::{AtomicBool, AtomicU64, Ordering}, Arc, LazyLock, Mutex};
use std::time::Duration;
use base64::Engine;

#[path = "phone_changes.rs"]
mod changes;

const TICK: Duration = Duration::from_secs(3);
const IMAGE_CAP: usize = 2 * 1024 * 1024;
static INPUTS: LazyLock<Mutex<HashMap<String, Vec<Preview>>>> = LazyLock::new(Mutex::default);
static SETTING_REVISION: AtomicU64 = AtomicU64::new(0);
static ENABLED: LazyLock<AtomicBool> = LazyLock::new(|| AtomicBool::new(relay_preview_get().unwrap_or(false)));

#[derive(Clone, Debug, Deserialize)]
pub(crate) struct Preview {
    pub seat: String,
    pub url: String,
    pub title: String,
    /// #17679: the port behind a named address, when discovery knows it.
    #[serde(default)]
    pub port: Option<u16>,
}

/// One target per server, whichever address each source has for it.
fn same_server(a: &Preview, b: &Preview) -> bool {
    let keys = |p: &Preview| [preview_probe::server_key(&p.url), p.port.map(|port| format!(":{port}"))];
    keys(a).iter().flatten().any(|key| keys(b).iter().flatten().any(|other| other == key))
}

fn to_front_page(p: &mut Preview) {
    if let Some(url) = preview_probe::front_page(&p.url) { p.url = url; }
}

fn valid_preview(p: &Preview) -> bool {
    tauri::Url::parse(&p.url).is_ok_and(|u| {
        matches!(u.scheme(), "http" | "https") && u.username().is_empty() && u.password().is_none()
            && u.host_str().is_some_and(preview_probe::loopback_host)
            && u.port_or_known_default().is_some() && !p.seat.is_empty() && !p.title.is_empty()
    })
}

#[tauri::command]
pub(crate) fn phone_preview_targets(project: String, mut targets: Vec<Preview>) -> Result<(), String> {
    if project.is_empty() || targets.len() > 128 || targets.iter().any(|p| !valid_preview(p)) {
        return Err("invalid local preview targets".into());
    }
    for target in &mut targets { to_front_page(target); }
    crate::lock_or_recover(&INPUTS).insert(project, targets);
    Ok(())
}

#[tauri::command]
pub(crate) fn relay_preview_get() -> Result<bool, String> {
    Ok(remote::read_config(&crate::desktop_bus_dir().join("config.json"))?["relayPreviewToPhone"].as_bool().unwrap_or(false))
}

#[tauri::command]
pub(crate) fn relay_preview_set(on: bool) -> Result<bool, String> {
    remote::save_setting("relayPreviewToPhone", on)?;
    ENABLED.store(on, Ordering::SeqCst);
    SETTING_REVISION.fetch_add(1, Ordering::SeqCst);
    Ok(on)
}

pub(super) fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

trait Publisher {
    fn request(&self, method: &str, path: &str, body: Option<Value>) -> impl std::future::Future<Output = Result<(u16, Value), String>> + Send;
}
struct LivePublisher { project: String }
impl Publisher for LivePublisher {
    async fn request(&self, method: &str, path: &str, body: Option<Value>) -> Result<(u16, Value), String> {
        let response = hub::hub_request(identity::hub_for_project(&self.project), method.into(), path.into(), body.map(|b| b.to_string())).await?;
        Ok((response.status, serde_json::from_str(&response.body).map_err(|e| e.to_string())?))
    }
}
fn accepted(response: (u16, Value)) -> Result<Value, String> {
    if (200..300).contains(&response.0) { Ok(response.1) }
    else { Err(format!("phone publisher HTTP {}: {}", response.0, response.1)) }
}

fn target_body(project: &str, id: &str, p: &Preview, machine: &str) -> Result<Value, String> {
    let url = tauri::Url::parse(&p.url).map_err(|e| e.to_string())?;
    Ok(json!({"project":project,"id":id,"machine":machine,"seat":p.seat,
        "url":p.url,"port":url.port_or_known_default(),"title":p.title}))
}

async fn publish_frame(hub: &impl Publisher, target: &Value, sequence: u64, captured_at: u64, png: Vec<u8>) -> Result<u64, String> {
    if png.len() > IMAGE_CAP || !png.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("snapshot is not a PNG within 2 MiB".into());
    }
    let mut body = json!({"project":target["project"],"id":target["id"],"sequence":sequence,
        "capturedAt":captured_at,"mimeType":"image/png","data":base64::engine::general_purpose::STANDARD.encode(png)});
    let response = hub.request("POST", "/phone/preview/snapshot", Some(body.clone())).await?;
    if response.0 == 404 {
        accepted(hub.request("POST", "/phone/preview/target", Some(target.clone())).await?)?;
        accepted(hub.request("POST", "/phone/preview/snapshot", Some(body.clone())).await?)?;
    } else if response.0 == 409 {
        let mut url = tauri::Url::parse("http://localhost/").map_err(|e| e.to_string())?;
        url.query_pairs_mut().append_pair("project", target["project"].as_str().ok_or("missing project")?)
            .append_pair("id", target["id"].as_str().ok_or("missing target id")?);
        let latest = accepted(hub.request("GET", &format!("/phone/preview/snapshot?{}", url.query().ok_or("missing query")?), None).await?)?;
        body["sequence"] = json!(latest["snapshot"]["sequence"].as_u64().ok_or("missing snapshot sequence")?.saturating_add(1));
        accepted(hub.request("POST", "/phone/preview/snapshot", Some(body.clone())).await?)?;
    } else { accepted(response)?; }
    body["sequence"].as_u64().ok_or_else(|| "missing snapshot sequence".into())
}

struct Target {
    body: Value,
    alive: Arc<AtomicBool>,
    busy: Arc<AtomicBool>,
    sequence: Arc<AtomicU64>,
    misses: u8,
    rejected: bool,
}

fn frame_task(capture: Arc<PhoneCapture>, target: &Target) {
    if target.busy.swap(true, Ordering::SeqCst) { return; }
    let body = target.body.clone();
    let (alive, busy, sequence) = (target.alive.clone(), target.busy.clone(), target.sequence.clone());
    tauri::async_runtime::spawn(async move {
        let project = body["project"].as_str().unwrap_or_default().to_owned();
        let id = body["id"].as_str().unwrap_or_default().to_owned();
        let url = body["url"].as_str().unwrap_or_default().to_owned();
        let capture_copy = capture.clone();
        let project_copy = project.clone();
        let id_copy = id.clone();
        let result = tauri::async_runtime::spawn_blocking(move || capture_copy.capture(&project_copy, &id_copy, &url)).await;
        if alive.load(Ordering::SeqCst) && ENABLED.load(Ordering::SeqCst) {
            match result {
                Ok(Ok(Some((captured, png)))) => {
                    let seq = sequence.fetch_add(1, Ordering::SeqCst) + 1;
                    match publish_frame(&LivePublisher { project: project.clone() }, &body, seq, captured, png).await {
                        Ok(published) => { sequence.fetch_max(published, Ordering::SeqCst); }
                        Err(error) => eprintln!("phone snapshot {project}: {error}"),
                    }
                }
                Ok(Ok(None)) => {},
                other => eprintln!("phone capture {project}: {other:?}"),
            }
        }
        busy.store(false, Ordering::SeqCst);
    });
}

fn retire(capture: Arc<PhoneCapture>, target: Target) {
    target.alive.store(false, Ordering::SeqCst);
    tauri::async_runtime::spawn(async move {
        // Finish any upload before stop, including its re-registration after a hub restart.
        while target.busy.load(Ordering::SeqCst) { tokio::time::sleep(Duration::from_millis(100)).await; }
        let project = target.body["project"].as_str().unwrap_or_default().to_owned();
        let id = target.body["id"].as_str().unwrap_or_default().to_owned();
        let publisher = LivePublisher { project: project.clone() };
        let close_project = project.clone();
        let close_id = id.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || capture.close(&close_project, &close_id)).await;
        for attempt in 0..3 {
            let response = publisher.request("POST", "/phone/preview/stop", Some(json!({"project":project,"id":id}))).await;
            match response {
                Ok((status, _)) if (200..300).contains(&status) || status == 400 || status == 403 => break,
                other => eprintln!("phone stop attempt {attempt}: {other:?}"),
            }
            tokio::time::sleep(TICK).await;
        }
    });
}

async fn refresh_target(capture: Arc<PhoneCapture>, mut target: Target) -> Option<Target> {
    let url = tauri::Url::parse(target.body["url"].as_str().unwrap_or_default()).ok()?;
    let alive = preview_probe::preview_origin_alive(url.host_str().unwrap_or_default().into(), url.port_or_known_default().unwrap_or(80)).await.unwrap_or(false);
    target.misses = if alive { 0 } else { target.misses.saturating_add(1) };
    if target.misses >= 2 || !ENABLED.load(Ordering::SeqCst) {
        retire(capture, target);
        return None;
    }
    if !alive || target.rejected { return Some(target); }
    let project = target.body["project"].as_str().unwrap_or_default().to_owned();
    let publisher = LivePublisher { project };
    match publisher.request("POST", "/phone/preview/target", Some(target.body.clone())).await {
        Ok((status, _)) if (200..300).contains(&status) && ENABLED.load(Ordering::SeqCst) => frame_task(capture, &target),
        Ok((status, body)) => {
            target.rejected = status == 400 || status == 403;
            eprintln!("phone target HTTP {status}: {body}");
        }
        Err(error) => eprintln!("phone target: {error}"),
    }
    Some(target)
}

pub(crate) fn start(app: tauri::AppHandle) {
    let capture = Arc::new(PhoneCapture::new(&app));
    tauri::async_runtime::spawn(changes_worker());
    tauri::async_runtime::spawn(discovery_worker());
    tauri::async_runtime::spawn(async move {
        let mut targets: HashMap<String, Target> = HashMap::new();
        let run = format!("{:016x}", rand::random::<u64>());
        let mut next_id = 0u64;
        let mut revision = SETTING_REVISION.load(Ordering::SeqCst);
        loop {
            let current_revision = SETTING_REVISION.load(Ordering::SeqCst);
            if current_revision != revision {
                for (_, target) in targets.drain() { retire(capture.clone(), target); }
                revision = current_revision;
            }
            let inputs = crate::lock_or_recover(&INPUTS).clone();
            let mut desired = HashSet::new();
            if ENABLED.load(Ordering::SeqCst) {
                for (project, previews) in inputs {
                    for p in previews {
                        let Ok(url) = tauri::Url::parse(&p.url) else { continue };
                        let key = format!("{project}\n{}\n{}", p.seat, url.origin().ascii_serialization());
                        desired.insert(key.clone());
                        if let std::collections::hash_map::Entry::Vacant(entry) = targets.entry(key) {
                            next_id += 1;
                            let id = format!("phone-{run}-{next_id}");
                            let machine = crate::agent_cli::local_machine_label();
                            if let Ok(body) = target_body(&project, &id, &p, &machine) {
                                entry.insert(Target { body, alive: Arc::new(AtomicBool::new(true)), busy: Arc::new(AtomicBool::new(false)), sequence: Arc::new(AtomicU64::new(0)), misses: 0, rejected: false });
                            }
                        }
                    }
                }
            }
            let mut refreshes = Vec::new();
            for (key, target) in targets.drain() {
                if !desired.contains(&key) { retire(capture.clone(), target); continue; }
                let capture = capture.clone();
                refreshes.push(async move { (key, refresh_target(capture, target).await) });
            }
            for (key, target) in futures_util::future::join_all(refreshes).await {
                if let Some(target) = target { targets.insert(key, target); }
            }
            tokio::time::sleep(TICK).await;
        }
    });
}

async fn publish_changes(hub: &impl Publisher, mut body: Value) -> Result<u64, String> {
    let response = hub.request("POST", "/phone/changes", Some(body.clone())).await?;
    if response.0 == 409 {
        let project = body["project"].as_str().ok_or("missing project")?;
        let mut query_url = tauri::Url::parse("http://localhost/").map_err(|e| e.to_string())?;
        query_url.query_pairs_mut().append_pair("project", project);
        let query = query_url.query().ok_or("missing query")?;
        let latest = accepted(hub.request("GET", &format!("/phone/changes?{query}"), None).await?)?;
        let sequence = latest["sequence"].as_u64().ok_or("missing changes sequence")?.saturating_add(1);
        body["sequence"] = json!(sequence);
        accepted(hub.request("POST", "/phone/changes", Some(body.clone())).await?)?;
    } else { accepted(response)?; }
    body["sequence"].as_u64().ok_or_else(|| "missing changes sequence".into())
}

/// The hub keeps 32 views and its phone shows the projects at work, so those with a session on this
/// Mac go first and the list stays under the limit. Sent alphabetically, the last ones never fit.
const CHANGES_PROJECTS: usize = 24;
fn changes_order(mut projects: Vec<String>, crew_rows: &str) -> Vec<String> {
    let hosted: HashSet<String> = crate::local_sessions::parse_herdr_seats(crew_rows)
        .into_iter().filter(|seat| seat.kind != "helper").map(|seat| seat.project).collect();
    projects.sort_by_key(|project| !hosted.contains(project));
    projects.truncate(CHANGES_PROJECTS);
    projects
}

async fn changes_worker() {
    let mut sequence = now();
    let mut rejected: HashMap<String, Value> = HashMap::new();
    let mut revision = SETTING_REVISION.load(Ordering::SeqCst);
    loop {
        let current_revision = SETTING_REVISION.load(Ordering::SeqCst);
        if revision != current_revision { rejected.clear(); revision = current_revision; }
        if ENABLED.load(Ordering::SeqCst) {
            let rows = std::fs::read_to_string(crate::desktop_bus_dir().join("crew-windows.txt")).unwrap_or_default();
            let checkouts = identity::known_projects().into_iter().filter(|p| crate::project_dir(p).is_some()).collect();
            for project in changes_order(checkouts, &rows) {
                if !ENABLED.load(Ordering::SeqCst) { break; }
                sequence = sequence.saturating_add(1).max(now());
                match changes::collect(&project, sequence).await {
                    Ok(body) if ENABLED.load(Ordering::SeqCst) => {
                        let mut content = body.clone();
                        if let Some(fields) = content.as_object_mut() { fields.remove("sequence"); fields.remove("capturedAt"); }
                        if rejected.get(&project) == Some(&content) { continue; }
                        match publish_changes(&LivePublisher { project: project.clone() }, body).await {
                            Ok(published) => { sequence = sequence.max(published); rejected.remove(&project); }
                            Err(error) => {
                                if error.starts_with("phone publisher HTTP 400:") || error.starts_with("phone publisher HTTP 403:") { rejected.insert(project, content); }
                                eprintln!("phone changes: {error}");
                            }
                        }
                    }
                    Ok(_) => {},
                    Err(error) => eprintln!("phone changes {project}: {error}"),
                }
            }
        }
        tokio::time::sleep(Duration::from_secs(6)).await;
    }
}

#[cfg(test)]
#[path = "phone_publish_tests.rs"]
mod tests;

async fn discovery_worker() {
    loop {
        if ENABLED.load(Ordering::SeqCst) {
            let rows = std::fs::read_to_string(crate::desktop_bus_dir().join("crew-windows.txt")).unwrap_or_default();
            for seat in crate::local_sessions::parse_herdr_seats(&rows).into_iter().filter(|s| s.kind != "helper") {
                if !ENABLED.load(Ordering::SeqCst) { break; }
                for url in preview_probe::background_announcements(&seat.project, &seat.agent).await {
                    let mut p = Preview { seat: seat.agent.clone(), url, title: format!("{}: dev server", seat.agent), port: None };
                    to_front_page(&mut p);
                    let known = crate::lock_or_recover(&INPUTS).get(&seat.project).is_some_and(|all| all.iter().any(|old| same_server(old, &p)));
                    if known || !valid_preview(&p) || crate::local_servers::own_address(&p.url) { continue; }
                    let mut inputs = crate::lock_or_recover(&INPUTS);
                    let previews = inputs.entry(seat.project.clone()).or_default();
                    if previews.len() < 128 && !previews.iter().any(|old| same_server(old, &p)) { previews.push(p); }
                }
            }
        }
        tokio::time::sleep(Duration::from_secs(15)).await;
    }
}
