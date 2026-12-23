// #16345: one composerDrafts row per verified Chat binding. Legacy composers use the
// project key until the orchestrator claims that draft on its first verified watch.
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

static DRAFT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn config_path() -> PathBuf {
    crate::desktop_bus_dir().join("config.json")
}

fn map_from(config: &Value) -> HashMap<String, Value> {
    config
        .get("composerDrafts")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default()
}

fn with_map(config: &Value, map: &HashMap<String, Value>) -> Result<Value, String> {
    let mut config = config.clone();
    let obj = config
        .as_object_mut()
        .ok_or_else(|| "config.json is not an object".to_string())?;
    obj.insert(
        "composerDrafts".into(),
        serde_json::to_value(map).map_err(|e| e.to_string())?,
    );
    Ok(config)
}

fn read_config() -> Value {
    fs::read_to_string(config_path())
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_else(|| Value::Object(Default::default()))
}

fn write_config(v: &Value) -> Result<(), String> {
    let path = config_path();
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(v).map_err(|e| e.to_string())?;
    // Whole or not at all: a relaunch can end this process in the middle of a write.
    let temp = path.with_extension("draft.tmp");
    fs::write(&temp, text).map_err(|e| e.to_string())?;
    fs::rename(temp, path).map_err(|e| e.to_string())
}

fn legacy_project(slot: &str) -> Option<String> {
    let [project, machine, seat, pane, session, worktree] =
        serde_json::from_str::<[String; 6]>(slot.strip_prefix("session:")?).ok()?;
    if seat != "orchestrator" || [&project, &machine, &pane, &session, &worktree]
        .iter().any(|part| part.is_empty()) {
        return None;
    }
    Some(project)
}

pub fn get(slot: String) -> Result<Option<Value>, String> {
    let _guard = crate::lock_or_recover(&DRAFT_LOCK);
    let config = read_config();
    let mut map = map_from(&config);
    if let Some(value) = map.get(&slot) {
        return Ok(Some(value.clone()));
    }
    let Some(draft) = legacy_project(&slot).and_then(|key| map.remove(&key)) else {
        return Ok(None);
    };
    map.insert(slot, draft.clone());
    write_config(&with_map(&config, &map)?)?;
    Ok(Some(draft))
}

/// `draft` is the JSON the frontend stringified: an object to store, or null to forget.
pub fn set(slot: String, draft: String) -> Result<(), String> {
    let value: Value = serde_json::from_str(&draft).map_err(|e| e.to_string())?;
    let _guard = crate::lock_or_recover(&DRAFT_LOCK);
    let config = read_config();
    let mut map = map_from(&config);
    if value.is_object() {
        map.insert(slot, value);
    } else {
        map.remove(&slot);
    }
    write_config(&with_map(&config, &map)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn with_map_preserves_other_keys_and_other_maps() {
        let mut map = HashMap::new();
        map.insert("p".into(), json!({ "text": "hi", "chips": [] }));
        let config = with_map(&json!({ "projectLens": { "p": "graph" } }), &map).unwrap();
        assert_eq!(map_from(&config), map);
        assert_eq!(config.get("projectLens"), Some(&json!({ "p": "graph" })));
    }

    #[test]
    fn with_map_refuses_a_non_object_config() {
        assert!(with_map(&json!([1]), &HashMap::new()).is_err());
    }

    /// The real path against actual disk in a temp bus dir: two projects keep separate drafts
    /// through a fresh read (a relaunch), and an empty draft forgets only its own row.
    #[test]
    fn the_real_path_drafts_survive_a_relaunch_and_clear_alone() {
        let _guard = crate::BUS_DIR_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let prior = std::env::var("AGENT_BUS_DIR").ok();
        let base = std::env::temp_dir().join(format!("trantor-composerdraft-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        unsafe { std::env::set_var("AGENT_BUS_DIR", &base) };

        assert!(get("a".into()).unwrap().is_none());
        let a = json!({ "text": "for a", "chips": [{ "path": "/x/shot.png", "size": 10 }] });
        let b = json!({ "text": "for b", "chips": [] });
        set("a".into(), a.to_string()).unwrap();
        set("b".into(), b.to_string()).unwrap();
        assert_eq!(get("a".into()).unwrap().unwrap(), a);
        assert_eq!(get("b".into()).unwrap().unwrap(), b);

        set("a".into(), "null".into()).unwrap();
        assert!(get("a".into()).unwrap().is_none(), "an emptied draft is forgotten");
        assert_eq!(get("b".into()).unwrap().unwrap(), b, "the other project's draft stays");
        assert!(set("a".into(), "not json".into()).is_err());

        let slot = |seat: &str, session: &str| format!(
            "session:{}", json!(["b", "studio", seat, "w1:p1", session, "/projects/b"])
        );
        let first = slot("orchestrator", "first");
        let next = slot("orchestrator", "next");
        assert_eq!(get(slot("seat", "first")).unwrap(), None);
        assert_eq!(get(first.clone()).unwrap(), Some(b.clone()));
        assert_eq!(get("b".into()).unwrap(), None);
        assert_eq!(get(next.clone()).unwrap(), None);
        set(next.clone(), a.to_string()).unwrap();
        assert_eq!(get(first.clone()).unwrap(), Some(b));
        set(first, "null".into()).unwrap();
        assert_eq!(get(next).unwrap(), Some(a));

        match prior {
            Some(v) => unsafe { std::env::set_var("AGENT_BUS_DIR", v) },
            None => unsafe { std::env::remove_var("AGENT_BUS_DIR") },
        }
        let _ = fs::remove_dir_all(&base);
    }
}
