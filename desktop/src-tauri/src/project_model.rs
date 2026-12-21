// Keep composer model picks local to the project and restore Claude's user default.
// Protection stays active through native confirmation, which can outlast a fixed timer.
use serde_json::{Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The legacy picker watches for this long; Chat additionally holds ModelRestore through consent.
pub const RESTORE_WINDOW: Duration = Duration::from_secs(8);
const POLL_EVERY: Duration = Duration::from_millis(250);
static RESTORE_WRITE: Mutex<()> = Mutex::new(());

fn global_file(home: &Path) -> PathBuf {
    home.join(".claude").join("settings.json")
}

fn local_file(checkout: &Path) -> PathBuf {
    checkout.join(".claude").join("settings.local.json")
}

/// The file as an object. A missing or unreadable file is an empty object; a file that exists but
/// is not an object is an error, so a write never replaces something we do not understand.
fn read_object(path: &Path) -> Result<Map<String, Value>, String> {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    if raw.trim().is_empty() {
        return Ok(Map::new());
    }
    match serde_json::from_str::<Value>(&raw) {
        Ok(Value::Object(m)) => Ok(m),
        Ok(_) => Err(format!("{} is not a JSON object", path.display())),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

fn write_object(path: &Path, obj: &Map<String, Value>) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(&Value::Object(obj.clone())).map_err(|e| e.to_string())?;
    // Write beside and rename, so Claude Code never reads a half-written settings file.
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, format!("{text}\n")).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

fn model_of(obj: &Map<String, Value>) -> Option<String> {
    obj.get("model").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(str::to_string)
}

/// The model a project's next session starts on: the project's local setting over the user file's.
/// The second field names where it came from ("local" / "global"), None when neither sets one.
pub fn effective(home: &Path, checkout: Option<&Path>) -> (Option<String>, Option<&'static str>) {
    if let Some(m) = checkout.and_then(|c| read_object(&local_file(c)).ok()).as_ref().and_then(model_of) {
        return (Some(m), Some("local"));
    }
    match read_object(&global_file(home)).ok().as_ref().and_then(model_of) {
        Some(m) => (Some(m), Some("global")),
        None => (None, None),
    }
}

/// The user file's "model" key exactly as it stood (None = the key was absent).
pub fn snapshot_global(home: &Path) -> Option<Value> {
    read_object(&global_file(home)).ok().and_then(|o| o.get("model").cloned())
}

/// Put the user file's "model" back to `before` if it differs now. Returns whether it rewrote.
/// Every other key is carried through untouched; an unreadable file is left alone.
pub fn restore_global(home: &Path, before: &Option<Value>) -> bool {
    restore_global_checked(home, before).unwrap_or(false)
}

fn restore_global_checked(home: &Path, before: &Option<Value>) -> Result<bool, String> {
    let _write = RESTORE_WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let path = global_file(home);
    let mut obj = read_object(&path)?;
    if obj.get("model") == before.as_ref() {
        return Ok(false);
    }
    match before {
        Some(v) => { obj.insert("model".into(), v.clone()); }
        None => { obj.remove("model"); }
    }
    write_object(&path, &obj)?;
    Ok(true)
}

/// Write the pick into the project's local settings: `Some(v)` sets {"model": v}, `None` (the
/// "default" pick) removes the key. Every other key in the file is kept.
pub fn write_local(checkout: &Path, model: Option<&str>) -> Result<(), String> {
    let path = local_file(checkout);
    let mut obj = read_object(&path)?;
    match model {
        Some(v) => { obj.insert("model".into(), Value::String(v.to_string())); }
        None => {
            if obj.remove("model").is_none() {
                return Ok(());
            }
        }
    }
    write_object(&path, &obj)
}

/// "default" is the picker's way of saying "no override": it removes the local key.
pub fn pick_value(picked: &str) -> Option<&str> {
    let v = picked.trim();
    if v.is_empty() || v == "default" { None } else { Some(v) }
}

/// The user-file value to restore to, shared by overlapping picks: a second pick inside the first
/// one's window would otherwise snapshot the model Claude Code had just rewritten and "restore" to
/// it. While a window is open the baseline from before the first pick stands.
pub struct Baseline {
    before: Option<Value>,
    until: Instant,
    active: usize,
}
pub type BaselineSlot = Mutex<Option<Baseline>>;
pub static BASELINE: BaselineSlot = Mutex::new(None);

pub fn claim_baseline(slot: &BaselineSlot, home: &Path, now: Instant, window: Duration) -> Option<Value> {
    let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
    let before = match guard.as_ref() {
        Some(b) if b.active > 0 || b.until > now => b.before.clone(),
        _ => snapshot_global(home),
    };
    let active = guard.as_ref().map_or(0, |b| b.active);
    *guard = Some(Baseline { before: before.clone(), until: now + window, active });
    before
}

// Keep the baseline alive while Claude waits for model consent (#17579).
// A fixed timer can expire before the person answers the native dialog.
pub struct ModelRestore<'a> {
    slot: &'a BaselineSlot,
    stop: std::sync::mpsc::Sender<()>,
    worker: Option<std::thread::JoinHandle<Result<bool, String>>>,
}

impl<'a> ModelRestore<'a> {
    pub fn start(slot: &'a BaselineSlot, home: PathBuf) -> Result<Self, String> {
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        let before = match guard.as_ref() {
            Some(b) if b.active > 0 || b.until > now => b.before.clone(),
            _ => read_object(&global_file(&home))?.get("model").cloned(),
        };
        let active = guard.as_ref().map_or(0, |b| b.active) + 1;
        *guard = Some(Baseline { before: before.clone(), until: now + RESTORE_WINDOW, active });
        let (stop, receiver) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            loop {
                let _ = restore_global_checked(&home, &before);
                if !matches!(receiver.recv_timeout(POLL_EVERY), Err(std::sync::mpsc::RecvTimeoutError::Timeout)) {
                    return restore_global_checked(&home, &before);
                }
            }
        });
        Ok(Self { slot, stop, worker: Some(worker) })
    }

    fn stop(&mut self) -> Result<(), String> {
        let Some(worker) = self.worker.take() else { return Ok(()) };
        let _ = self.stop.send(());
        let result = worker.join().map_err(|_| "Default model restoration stopped unexpectedly".to_string());
        let mut guard = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(b) = guard.as_mut() {
            b.active -= 1;
            b.until = Instant::now() + RESTORE_WINDOW;
        }
        result??;
        Ok(())
    }

    pub fn finish(mut self) -> Result<(), String> { self.stop() }
}

impl Drop for ModelRestore<'_> {
    fn drop(&mut self) { let _ = self.stop(); }
}

/// Watch the user file until `deadline` and put "model" back whenever Claude Code has rewritten it.
/// Blocking: the command runs it on its own thread. Returns how many times it had to restore.
pub fn settle(home: &Path, before: &Option<Value>, deadline: Instant, every: Duration) -> usize {
    let mut restored = 0;
    loop {
        if restore_global(home, before) {
            restored += 1;
        }
        if Instant::now() >= deadline {
            return restored;
        }
        std::thread::sleep(every);
    }
}

/// The whole pick, minus the pane send: claim the baseline, write the project's local setting, and
/// start the watcher. The caller sends `/model <v>` after this returns, so the snapshot always
/// precedes Claude Code's rewrite. A missing checkout skips the local write but still protects the
/// user file.
pub fn begin_pick(home: PathBuf, checkout: Option<PathBuf>, picked: &str) -> Result<(), String> {
    let before = claim_baseline(&BASELINE, &home, Instant::now(), RESTORE_WINDOW);
    if let Some(dir) = checkout.as_deref() {
        write_local(dir, pick_value(picked))?;
    }
    let deadline = Instant::now() + RESTORE_WINDOW;
    std::thread::spawn(move || { settle(&home, &before, deadline, POLL_EVERY); });
    Ok(())
}

pub fn home_dir() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A throwaway HOME and checkout; nothing here is ever the real ~/.claude.
    struct Sandbox {
        root: PathBuf,
    }
    impl Sandbox {
        fn new(tag: &str) -> Self {
            let root = std::env::temp_dir().join(format!("trantor-projectmodel-{tag}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            fs::create_dir_all(root.join("home/.claude")).unwrap();
            fs::create_dir_all(root.join("checkout")).unwrap();
            Sandbox { root }
        }
        fn home(&self) -> PathBuf { self.root.join("home") }
        fn checkout(&self) -> PathBuf { self.root.join("checkout") }
        fn put_global(&self, v: Value) {
            self.put_raw(&v.to_string());
        }
        fn put_raw(&self, text: &str) {
            let _write = RESTORE_WRITE.lock().unwrap();
            fs::write(global_file(&self.home()), text).unwrap();
        }
        fn global(&self) -> Value {
            serde_json::from_str(&fs::read_to_string(global_file(&self.home())).unwrap()).unwrap()
        }
        fn local(&self) -> Option<Value> {
            fs::read_to_string(local_file(&self.checkout())).ok().map(|s| serde_json::from_str(&s).unwrap())
        }
    }
    impl Drop for Sandbox {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.root); }
    }

    #[test]
    fn consent_outliving_the_old_window_keeps_the_original_default() {
        let sb = Sandbox::new("consent");
        sb.put_global(json!({"model": "sonnet", "theme": "dark"}));
        let slot = Mutex::new(None);
        let restore = ModelRestore::start(&slot, sb.home()).unwrap();
        std::thread::sleep(RESTORE_WINDOW + Duration::from_millis(50));
        let later = Instant::now();
        sb.put_global(json!({"model": "opus", "theme": "light"}));
        assert_eq!(claim_baseline(&slot, &sb.home(), later, RESTORE_WINDOW), Some(json!("sonnet")));
        restore.finish().unwrap();
        assert_eq!(sb.global(), json!({"model": "sonnet", "theme": "light"}));
        assert_eq!(slot.lock().unwrap().as_ref().unwrap().active, 0);
    }

    #[test]
    fn cancelled_switch_restores_an_absent_default() {
        let sb = Sandbox::new("cancel-consent");
        sb.put_global(json!({"theme": "dark"}));
        let slot = Mutex::new(None);
        let restore = ModelRestore::start(&slot, sb.home()).unwrap();
        sb.put_global(json!({"model": "opus", "theme": "dark"}));
        drop(restore);
        assert_eq!(sb.global(), json!({"theme": "dark"}));
    }

    #[test]
    fn overlapping_dialogs_share_a_baseline_until_both_finish() {
        let sb = Sandbox::new("overlapping-dialogs");
        sb.put_global(json!({"model": "sonnet"}));
        let slot = Mutex::new(None);
        let first = ModelRestore::start(&slot, sb.home()).unwrap();
        let second = ModelRestore::start(&slot, sb.home()).unwrap();
        first.finish().unwrap();
        assert_eq!(slot.lock().unwrap().as_ref().unwrap().active, 1);
        sb.put_global(json!({"model": "fable"}));
        second.finish().unwrap();
        assert_eq!(sb.global(), json!({"model": "sonnet"}));
    }

    #[test]
    fn unreadable_baseline_prevents_switch_and_restore_errors_are_reported() {
        let sb = Sandbox::new("invalid-baseline");
        let slot = Mutex::new(None);
        sb.put_raw("invalid");
        assert!(ModelRestore::start(&slot, sb.home()).is_err());
        assert_eq!(fs::read_to_string(global_file(&sb.home())).unwrap(), "invalid");
        sb.put_global(json!({"model": "sonnet"}));
        let restore = ModelRestore::start(&slot, sb.home()).unwrap();
        sb.put_raw("invalid");
        assert!(restore.finish().is_err());
    }

    #[test]
    fn a_pick_writes_the_local_file_and_leaves_the_user_file_untouched() {
        let sb = Sandbox::new("local");
        let global = json!({ "model": "sonnet", "theme": "dark" });
        sb.put_global(global.clone());
        fs::create_dir_all(sb.checkout().join(".claude")).unwrap();
        fs::write(local_file(&sb.checkout()), r#"{"permissions":{"allow":["Bash(ls)"]}}"#).unwrap();

        write_local(&sb.checkout(), pick_value("opus")).unwrap();

        assert_eq!(sb.local().unwrap(), json!({ "model": "opus", "permissions": { "allow": ["Bash(ls)"] } }), "other keys kept");
        assert_eq!(sb.global(), global, "writing the local file never touches the user file");
    }

    #[test]
    fn the_user_file_is_restored_after_claude_code_rewrites_it() {
        let sb = Sandbox::new("restore");
        sb.put_global(json!({ "model": "sonnet", "theme": "dark" }));
        let before = claim_baseline(&Mutex::new(None), &sb.home(), Instant::now(), RESTORE_WINDOW);
        assert_eq!(before, Some(json!("sonnet")));

        // Claude Code handles /model opus and persists it to the user file, adding its own key too.
        sb.put_global(json!({ "model": "opus", "theme": "dark", "other": 1 }));
        let restored = settle(&sb.home(), &before, Instant::now() + Duration::from_millis(60), Duration::from_millis(10));

        assert!(restored >= 1);
        assert_eq!(sb.global(), json!({ "model": "sonnet", "theme": "dark", "other": 1 }), "only model goes back");
    }

    #[test]
    fn a_late_rewrite_inside_the_window_is_still_undone() {
        let sb = Sandbox::new("late");
        sb.put_global(json!({ "model": "sonnet" }));
        let before = snapshot_global(&sb.home());
        let home = sb.home();
        let writer = std::thread::spawn({
            let home = home.clone();
            move || {
                std::thread::sleep(Duration::from_millis(40));
                fs::write(global_file(&home), json!({ "model": "fable" }).to_string()).unwrap();
            }
        });
        settle(&home, &before, Instant::now() + Duration::from_millis(300), Duration::from_millis(10));
        writer.join().unwrap();
        assert_eq!(sb.global(), json!({ "model": "sonnet" }));
    }

    #[test]
    fn an_absent_user_model_is_removed_again() {
        let sb = Sandbox::new("absent");
        sb.put_global(json!({ "theme": "dark" }));
        let before = snapshot_global(&sb.home());
        assert_eq!(before, None);
        sb.put_global(json!({ "theme": "dark", "model": "opus" }));
        assert!(restore_global(&sb.home(), &before));
        assert_eq!(sb.global(), json!({ "theme": "dark" }));
        assert!(!restore_global(&sb.home(), &before), "nothing to undo the second time");
    }

    #[test]
    fn an_overlapping_pick_keeps_the_baseline_from_before_the_first() {
        let sb = Sandbox::new("overlap");
        sb.put_global(json!({ "model": "sonnet" }));
        let slot = Mutex::new(None);
        let t0 = Instant::now();
        assert_eq!(claim_baseline(&slot, &sb.home(), t0, Duration::from_secs(8)), Some(json!("sonnet")));
        sb.put_global(json!({ "model": "opus" })); // the first pick's rewrite
        assert_eq!(claim_baseline(&slot, &sb.home(), t0 + Duration::from_secs(2), Duration::from_secs(8)), Some(json!("sonnet")));
        // Once the window has lapsed the next pick snapshots afresh.
        assert_eq!(claim_baseline(&slot, &sb.home(), t0 + Duration::from_secs(60), Duration::from_secs(8)), Some(json!("opus")));
    }

    #[test]
    fn the_effective_model_is_local_over_global() {
        let sb = Sandbox::new("effective");
        assert_eq!(effective(&sb.home(), Some(&sb.checkout())), (None, None));
        sb.put_global(json!({ "model": "sonnet" }));
        assert_eq!(effective(&sb.home(), Some(&sb.checkout())), (Some("sonnet".into()), Some("global")));
        write_local(&sb.checkout(), Some("opus")).unwrap();
        assert_eq!(effective(&sb.home(), Some(&sb.checkout())), (Some("opus".into()), Some("local")));
        // Another project's checkout, with no local file, still reads the global value.
        let other = sb.root.join("other");
        fs::create_dir_all(&other).unwrap();
        assert_eq!(effective(&sb.home(), Some(&other)), (Some("sonnet".into()), Some("global")));
        assert_eq!(effective(&sb.home(), None), (Some("sonnet".into()), Some("global")));
    }

    #[test]
    fn default_removes_the_local_key_and_keeps_the_rest() {
        let sb = Sandbox::new("default");
        sb.put_global(json!({ "model": "sonnet" }));
        fs::create_dir_all(sb.checkout().join(".claude")).unwrap();
        fs::write(local_file(&sb.checkout()), r#"{"model":"opus","env":{"A":"1"}}"#).unwrap();

        write_local(&sb.checkout(), pick_value("default")).unwrap();

        assert_eq!(sb.local().unwrap(), json!({ "env": { "A": "1" } }));
        assert_eq!(effective(&sb.home(), Some(&sb.checkout())), (Some("sonnet".into()), Some("global")));
        // "default" with no local file creates nothing.
        let fresh = sb.root.join("fresh");
        write_local(&fresh, None).unwrap();
        assert!(!local_file(&fresh).exists());
    }

    #[test]
    fn a_settings_file_that_is_not_an_object_is_never_overwritten() {
        let sb = Sandbox::new("notobject");
        fs::create_dir_all(sb.checkout().join(".claude")).unwrap();
        fs::write(local_file(&sb.checkout()), "[1,2]").unwrap();
        assert!(write_local(&sb.checkout(), Some("opus")).is_err());
        assert_eq!(fs::read_to_string(local_file(&sb.checkout())).unwrap(), "[1,2]");
    }
}
