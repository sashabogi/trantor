// Per-machine checkout locations share the existing ~/.agent-bus/config.json preferences.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, fs, io::{BufRead, BufReader, Read}, path::{Path, PathBuf}, sync::Mutex};

#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preferences {
    projects_root: Option<PathBuf>,
    #[serde(default)]
    project_folders: HashMap<String, PathBuf>,
}

#[derive(Serialize)]
pub(crate) struct ResolvedRoot {
    pub path: PathBuf,
    source: &'static str,
}

// Keyed by config path so independent bus directories never share a preference. Reads take only
// this lock; successful writes replace the cached value before returning to the webview.
// The mtime rides in the key, so an edit from the CLI or by hand is picked up on the next read.
static CACHE: Mutex<Option<(PathBuf, Option<std::time::SystemTime>, Preferences)>> = Mutex::new(None);
// Transcript scans are bounded but not free, and the band and panes ask often: one answer per
// project for a minute, hits and misses alike.
static RECORDS: Mutex<Option<HashMap<String, (std::time::Instant, Option<PathBuf>)>>> = Mutex::new(None);
const RECORDS_TTL: std::time::Duration = std::time::Duration::from_secs(60);

fn mtime(path: &Path) -> Option<std::time::SystemTime> { fs::metadata(path).and_then(|m| m.modified()).ok() }

fn config_path() -> PathBuf { crate::desktop_bus_dir().join("config.json") }
fn home() -> PathBuf { PathBuf::from(std::env::var_os("HOME").unwrap_or_default()) }

fn read_config(path: &Path) -> Result<Value, String> {
    match fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str(&raw).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(e) => Err(e.to_string()),
    }
}

fn preferences(path: &Path) -> Preferences {
    let mut cache = crate::lock_or_recover(&CACHE);
    let stamp = mtime(path);
    if let Some((key, at, prefs)) = cache.as_ref() {
        if key == path && *at == stamp { return prefs.clone(); }
    }
    let prefs: Preferences = read_config(path).ok().and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default();
    *cache = Some((path.to_owned(), stamp, prefs.clone()));
    prefs
}

fn resolve_root(env: Option<PathBuf>, saved: Option<PathBuf>, home: &Path) -> ResolvedRoot {
    if let Some(path) = env { return ResolvedRoot { path, source: "TRANTOR_DEV_ROOT" }; }
    if let Some(path) = saved.filter(|p| p.is_absolute()) { return ResolvedRoot { path, source: "setting" }; }
    ResolvedRoot { path: home.join("development"), source: "default" }
}

pub(crate) fn resolved_root() -> ResolvedRoot {
    resolve_root(std::env::var_os("TRANTOR_DEV_ROOT").map(PathBuf::from), preferences(&config_path()).projects_root, &home())
}

fn validate_directory(path: &Path) -> Result<(), String> {
    if !path.is_absolute() || !path.is_dir() { return Err("Choose an existing folder with an absolute path".into()); }
    Ok(())
}

fn valid_project(project: &str) -> bool {
    !project.is_empty() && project.len() <= 80 && !project.contains("..")
        && project.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn save(path: &Path, project: Option<&str>, directory: Option<PathBuf>) -> Result<(), String> {
    if let Some(dir) = directory.as_ref() { validate_directory(dir)?; }
    if project.is_some_and(|id| !valid_project(id)) { return Err("Invalid project id".into()); }
    let mut cache = crate::lock_or_recover(&CACHE);
    let mut config = read_config(path)?;
    let object = config.as_object_mut().ok_or("config.json is not an object")?;
    if let Some(project) = project {
        let folders = object.entry("projectFolders").or_insert_with(|| json!({}));
        let folders = folders.as_object_mut().ok_or("projectFolders is not an object")?;
        if let Some(dir) = directory { folders.insert(project.into(), json!(dir)); }
        else { folders.remove(project); }
    } else if let Some(dir) = directory { object.insert("projectsRoot".into(), json!(dir)); }
    else { object.remove("projectsRoot"); }
    let prefs = serde_json::from_value(config.clone()).map_err(|e| e.to_string())?;
    if let Some(parent) = path.parent() { fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
    let temp = path.with_extension("projects.tmp");
    fs::write(&temp, serde_json::to_vec_pretty(&config).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(temp, path).map_err(|e| e.to_string())?;
    *cache = Some((path.to_owned(), mtime(path), prefs));
    Ok(())
}

#[tauri::command]
pub(crate) fn projects_root_get() -> ResolvedRoot { resolved_root() }

#[tauri::command]
pub(crate) fn projects_root_set(path: Option<PathBuf>) -> Result<ResolvedRoot, String> {
    save(&config_path(), None, path)?;
    Ok(resolved_root())
}

#[tauri::command]
pub(crate) fn project_folder_set(project: String, path: PathBuf) -> Result<(), String> {
    save(&config_path(), Some(&project), Some(path))
}

fn record_operator_checkout(directory: &Path) -> Result<PathBuf, String> {
    let checkout = fs::canonicalize(directory).map_err(|e| format!("cannot resolve the operator checkout: {e}"))?;
    let folder = checkout.join(".trantor");
    let path = folder.join("project.json");
    let mut model = match fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str::<Value>(&raw).map_err(|e| format!(".trantor/project.json is invalid: {e}"))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(e) => return Err(format!("cannot read .trantor/project.json: {e}")),
    };
    let object = model.as_object_mut().ok_or(".trantor/project.json is not an object")?;
    object.insert("operatorCheckout".into(), json!(checkout));
    fs::create_dir_all(&folder).map_err(|e| format!("cannot create .trantor: {e}"))?;
    let temp = folder.join(format!(".project.json.{}.tmp", std::process::id()));
    fs::write(&temp, serde_json::to_vec_pretty(&model).map_err(|e| e.to_string())?)
        .map_err(|e| format!("cannot write .trantor/project.json: {e}"))?;
    fs::rename(&temp, &path).map_err(|e| format!("cannot replace .trantor/project.json: {e}"))?;
    Ok(checkout)
}

#[tauri::command]
pub(crate) fn operator_checkout_set(project: String) -> Result<(), String> {
    let directory = project_dir(&project).ok_or_else(|| format!("no local checkout for {project}"))?;
    record_operator_checkout(&directory).map(|_| ())
}

pub(crate) fn project_dir(project: &str) -> Option<PathBuf> {
    let prefs = preferences(&config_path());
    let root = resolve_root(std::env::var_os("TRANTOR_DEV_ROOT").map(PathBuf::from), prefs.projects_root.clone(), &home());
    find_project_with(&root.path, &prefs.project_folders, project, |id| claude_checkout_cached(&home(), id))
}

fn registered_projects_in(root: &Path, overrides: &HashMap<String, PathBuf>) -> Vec<String> {
    let mut projects = std::collections::BTreeSet::new();
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.take(200).flatten() {
            let path = entry.path();
            if !path.is_dir() { continue; }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name.starts_with('_') { continue; }
            if let Some(id) = crate::identity::project_id_of(&path).or_else(|| valid_project(&name).then_some(name)) {
                projects.insert(id);
            }
        }
    }
    for (id, path) in overrides {
        if valid_project(id) && path.is_absolute() && path.is_dir() { projects.insert(id.clone()); }
    }
    projects.into_iter().take(200).collect()
}

pub(crate) fn registered_projects() -> Vec<String> {
    let prefs = preferences(&config_path());
    let root = resolve_root(std::env::var_os("TRANTOR_DEV_ROOT").map(PathBuf::from), prefs.projects_root.clone(), &home());
    registered_projects_in(&root.path, &prefs.project_folders)
}

#[cfg(test)]
fn find_project(root: &Path, overrides: &HashMap<String, PathBuf>, home: &Path, project: &str) -> Option<PathBuf> {
    find_project_with(root, overrides, project, |id| claude_checkout(home, id))
}

fn find_project_with(root: &Path, overrides: &HashMap<String, PathBuf>, project: &str, records: impl FnOnce(&str) -> Option<PathBuf>) -> Option<PathBuf> {
    if !valid_project(project) { return None; }
    crate::identity::checkout_for(root, project)
        .or_else(|| overrides.get(project).filter(|p| p.is_absolute() && p.is_dir()).cloned())
        .or_else(|| records(project))
}

fn claude_checkout_cached(home: &Path, project: &str) -> Option<PathBuf> {
    let key = format!("{}\0{project}", home.display());
    if let Some((at, hit)) = crate::lock_or_recover(&RECORDS).as_ref().and_then(|m| m.get(&key)) {
        if at.elapsed() < RECORDS_TTL && hit.as_ref().map_or(true, |p| p.is_dir()) { return hit.clone(); }
    }
    let hit = claude_checkout(home, project);
    crate::lock_or_recover(&RECORDS).get_or_insert_with(HashMap::new).insert(key, (std::time::Instant::now(), hit.clone()));
    hit
}

fn claude_checkout(home: &Path, project: &str) -> Option<PathBuf> {
    // Slugs are lossy (a dash might be a separator or part of a filename). Only transcript cwds
    // are authoritative. Bound directory entries, total transcripts, bytes and lines read.
    let mut remaining = 256usize;
    for dir in fs::read_dir(home.join(".claude/projects")).ok()?.take(200).flatten() {
        if !dir.file_type().is_ok_and(|t| t.is_dir()) { continue; }
        let Ok(files) = fs::read_dir(dir.path()) else { continue };
        for file in files.take(32).flatten() {
            let path = file.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") { continue; }
            if !file.file_type().is_ok_and(|t| t.is_file()) { continue; }
            if remaining == 0 { return None; }
            remaining -= 1;
            let Ok(file) = fs::File::open(path) else { continue };
            for line in BufReader::new(file.take(64 * 1024)).lines().take(20).map_while(Result::ok) {
                let Ok(record) = serde_json::from_str::<Value>(&line) else { continue };
                let Some(cwd) = record.get("cwd").and_then(Value::as_str).map(PathBuf::from) else { continue };
                if !cwd.is_absolute() || !cwd.is_dir() { continue; }
                let matches = match crate::identity::project_id_of(&cwd) {
                    Some(id) => id == project,
                    None => cwd.file_name().and_then(|s| s.to_str()) == Some(project),
                };
                if matches { return Some(cwd); }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("projects-folder-{}-{}", std::process::id(), rand::random::<u64>()));
            fs::create_dir_all(&path).unwrap(); Self(path)
        }
        fn dir(&self, name: &str) -> PathBuf { let p = self.0.join(name); fs::create_dir_all(&p).unwrap(); p }
    }
    impl Drop for Temp { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }

    #[test]
    fn resolution_order_env_setting_default() {
        let t = Temp::new(); let env = t.dir("env"); let saved = t.dir("code");
        let r = resolve_root(Some(env.clone()), Some(saved.clone()), &t.0);
        assert_eq!(r.path, env); assert_eq!(r.source, "TRANTOR_DEV_ROOT");
        let r = resolve_root(None, Some(saved.clone()), &t.0);
        assert_eq!(r.path, saved); assert_eq!(r.source, "setting");
        let r = resolve_root(None, None, &t.0);
        assert_eq!(r.path, t.0.join("development")); assert_eq!(r.source, "default");
    }

    #[test]
    fn saves_root_and_override_preserving_config_and_refreshing_cache() {
        let t = Temp::new(); let config = t.0.join("config.json");
        fs::write(&config, r#"{"url":"http://hub","projectLens":{"demo":"code"}}"#).unwrap();
        assert!(preferences(&config).projects_root.is_none());
        let root = t.dir("code"); let odd = t.dir("elsewhere/renamed");
        save(&config, None, Some(root.clone())).unwrap();
        save(&config, Some("demo"), Some(odd.clone())).unwrap();
        let prefs = preferences(&config);
        assert_eq!(prefs.projects_root, Some(root.clone()));
        assert_eq!(find_project(&root, &prefs.project_folders, &t.0, "demo"), Some(odd));
        let direct = t.dir("code/demo");
        assert_eq!(find_project(&root, &prefs.project_folders, &t.0, "demo"), Some(direct));
        save(&config, None, None).unwrap();
        assert!(preferences(&config).projects_root.is_none());
        let reread = read_config(&config).unwrap();
        assert_eq!(reread["url"], "http://hub"); assert_eq!(reread["projectLens"]["demo"], "code");
        assert_eq!(reread["projectFolders"]["demo"], json!(t.0.join("elsewhere/renamed")));
    }

    #[test]
    fn registered_projects_include_root_markers_and_existing_overrides() {
        let t = Temp::new(); let root = t.dir("code"); let plain = t.dir("code/plain");
        let renamed = t.dir("code/renamed"); let outside = t.dir("outside");
        fs::create_dir_all(renamed.join(".trantor")).unwrap();
        fs::write(renamed.join(".trantor/project.json"), r#"{"id":"canonical"}"#).unwrap();
        t.dir("code/.hidden");
        let mut overrides = HashMap::new();
        overrides.insert("outside-app".into(), outside);
        overrides.insert("bad/name".into(), t.0.clone());
        overrides.insert("missing".into(), t.0.join("missing"));
        assert_eq!(registered_projects_in(&root, &overrides), ["canonical", "outside-app", "plain"]);
        assert!(plain.is_dir());
    }

    #[test]
    fn rejects_files_missing_and_relative_paths_without_writing() {
        let t = Temp::new(); let config = t.0.join("config.json"); let file = t.0.join("file");
        fs::write(&file, "not a directory").unwrap();
        for path in [file, t.0.join("missing"), PathBuf::from("relative")] {
            assert!(save(&config, None, Some(path.clone())).is_err());
            assert!(save(&config, Some("demo"), Some(path)).is_err());
        }
        assert!(!config.exists());
    }

    #[test]
    fn claude_records_use_cwd_basename_or_marker_not_lossy_slug() {
        let t = Temp::new(); let root = t.dir("empty-root");
        let records = t.dir(".claude/projects/-a-lossy-slug"); let cwd = t.dir("outside/my-app");
        let transcript = records.join("session.jsonl");
        fs::write(&transcript, format!("not json\n{{\"type\":\"summary\"}}\n{}\n", json!({"cwd":cwd}))).unwrap();
        assert_eq!(find_project(&root, &HashMap::new(), &t.0, "my-app"), Some(cwd.clone()));
        fs::create_dir_all(cwd.join(".trantor")).unwrap();
        fs::write(cwd.join(".trantor/project.json"), r#"{"id":"canonical"}"#).unwrap();
        assert_eq!(find_project(&root, &HashMap::new(), &t.0, "canonical"), Some(cwd));
        assert_eq!(find_project(&root, &HashMap::new(), &t.0, "my-app"), None);
        assert_eq!(find_project(&root, &HashMap::new(), &t.0, "../escape"), None);
        fs::write(transcript, format!("{}{}\n", "{}\n".repeat(20), json!({"cwd": t.0.join("outside/my-app")}))).unwrap();
        assert_eq!(find_project(&root, &HashMap::new(), &t.0, "canonical"), None);
    }

    #[test]
    fn records_lookup_is_cached_for_hits_and_misses() {
        let t = Temp::new(); let records = t.dir(".claude/projects/-x"); let cwd = t.dir("away/cached-app");
        assert_eq!(claude_checkout_cached(&t.0, "cached-app"), None);
        fs::write(records.join("s.jsonl"), format!("{}\n", json!({"cwd": cwd}))).unwrap();
        assert_eq!(claude_checkout_cached(&t.0, "cached-app"), None, "a miss is remembered for the TTL");
        assert_eq!(claude_checkout(&t.0, "cached-app"), Some(cwd), "the uncached scan sees the new record");
    }

    #[test]
    fn project_open_preserves_marker_fields_and_records_the_canonical_checkout() {
        let t = Temp::new(); let checkout = t.dir("checkout");
        fs::create_dir_all(checkout.join(".trantor")).unwrap();
        let path = checkout.join(".trantor/project.json");
        fs::write(&path, r#"{"id":"canonical","since":"2026-12-04"}"#).unwrap();
        let recorded = record_operator_checkout(&checkout).unwrap();
        let model: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(model["id"], "canonical");
        assert_eq!(model["since"], "2026-12-04");
        assert_eq!(model["operatorCheckout"], json!(recorded));
        assert_eq!(record_operator_checkout(&checkout).unwrap(), recorded);
        fs::write(&path, "not json").unwrap();
        assert!(record_operator_checkout(&checkout).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "not json");
    }

    #[test]
    fn an_outside_edit_to_config_is_picked_up() {
        let t = Temp::new(); let config = t.0.join("config.json"); let root = t.dir("code");
        fs::write(&config, "{}").unwrap();
        assert!(preferences(&config).projects_root.is_none());
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&config, json!({"projectsRoot": root}).to_string()).unwrap();
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
        fs::File::options().write(true).open(&config).unwrap().set_modified(later).unwrap();
        assert_eq!(preferences(&config).projects_root, Some(root));
    }
}
