use serde::Serialize;
use std::{collections::HashMap, path::Path, sync::Mutex};

#[derive(Clone, Serialize)]
pub(crate) struct HandoffState {
    project: String,
    id: String,
    state: &'static str,
    reason: Option<String>,
    task: Option<String>,
    #[serde(rename = "claimantSessionId")]
    claimant_session_id: Option<String>,
}

const CLAIM_TTL_SECONDS: u64 = 600;

fn record_state(record: &serde_json::Value, stamp: u64, now: u64) -> &'static str {
    if record["consumed"] == true { return "RECAPPED"; }
    if record["trigger"] == "idle-retire" { return "IDLE"; }
    if record["consumed"] != false { return "IDLE"; }
    let live_claim = record["claim"]["expiresAt"].as_u64().is_some_and(|expiry| expiry > now);
    let fresh_baton = matches!(record["trigger"].as_str(), Some("manual-baton" | "manual-cli" | "handoff_now" | "clicked" | "countdown" | "unattended"))
        && stamp <= now && now - stamp < CLAIM_TTL_SECONDS;
    if !live_claim && !fresh_baton { return "IDLE"; }
    if live_claim { return "CLAIMED"; }
    record["states"].as_array()
        .and_then(|states| states.iter().rev().find_map(|s| match s["state"].as_str()? {
            "written" => Some("WRITTEN"), "ended" => Some("ENDED"),
            "opened" => Some("OPENED"), "failed" => Some("FAILED"), _ => None,
        })).unwrap_or("WRITTEN")
}

fn handoff_task(record: &serde_json::Value) -> Option<String> {
    if let Some(task) = record["state"]["task"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        return Some(task.to_string());
    }
    static TASK: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let heading = TASK.get_or_init(|| regex::Regex::new(
        r"(?i)^(?:#{1,6}\s+|\*\*)?TASK\b(?:\s*\([^)]*\))?(?:\*\*)?\s*(?::\s*(.*))?$"
    ).expect("task heading regex"));
    let mut in_task = false;
    for raw in record["summary"].as_str()?.lines() {
        let line = raw.trim();
        if let Some(found) = heading.captures(line) {
            in_task = true;
            let inline = found.get(1).map_or("", |m| m.as_str()).trim();
            if !inline.is_empty() { return Some(inline.to_string()); }
            continue;
        }
        if !in_task || line.is_empty() { continue; }
        let markdown_heading = line.split_once(' ').is_some_and(|(prefix, _)|
            prefix.len() <= 6 && prefix.chars().all(|c| c == '#'));
        if markdown_heading || line.chars().all(|c| !c.is_lowercase()) {
            return None;
        }
        let task = line.strip_prefix("- ").or_else(|| line.strip_prefix("* ")).unwrap_or(line);
        return Some(task.trim_matches('*').trim().to_string());
    }
    None
}

fn claimant_session(record: &serde_json::Value, state: &str) -> Option<String> {
    let owner = match state {
        "CLAIMED" => &record["claim"],
        "RECAPPED" => &record["consumedBy"],
        _ => return None,
    };
    owner["session_id"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn read_states(dir: &Path) -> Vec<HandoffState> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default().as_secs();
    read_states_at(dir, now)
}

fn read_states_at(dir: &Path, now: u64) -> Vec<HandoffState> {
    let mut latest: HashMap<String, (u64, HandoffState)> = HashMap::new();
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("recap-pending-") { continue; }
        let Some(stem) = name.strip_suffix(".json") else { continue };
        let Some((project, stamp)) = stem.rsplit_once('-') else { continue };
        let Ok(stamp) = stamp.parse::<u64>() else { continue };
        let Ok(body) = std::fs::read_to_string(entry.path()) else { continue };
        let Ok(record) = serde_json::from_str::<serde_json::Value>(&body) else { continue };
        let state = record_state(&record, stamp, now);
        let reason = record["states"].as_array().and_then(|states| states.last())
            .and_then(|s| s["reason"].as_str()).or(record["reason"].as_str()).map(str::to_string);
        let claimant_session_id = claimant_session(&record, state);
        let task = claimant_session_id.as_ref().and_then(|_| handoff_task(&record));
        let item = HandoffState { project: project.to_string(), id: stem.to_string(), state, reason, task, claimant_session_id };
        if latest.get(project).is_none_or(|(prior, _)| stamp > *prior) {
            latest.insert(project.to_string(), (stamp, item));
        }
    }
    latest.into_values().map(|(_, item)| item).collect()
}

struct ChainState { snapshot: HandoffState, previous_id: Option<String> }
static CHAINS: Mutex<Vec<ChainState>> = Mutex::new(Vec::new());

pub(crate) fn chain_stage(project: &str, state: &'static str, reason: Option<String>) {
    let mut chains = crate::lock_or_recover(&CHAINS);
    if let Some(chain) = chains.iter_mut().find(|c| c.snapshot.project == project) {
        chain.snapshot.state = state;
        chain.snapshot.reason = reason;
    }
}

pub(crate) fn chain_begin(project: &str) {
    let previous_id = read_states(&crate::desktop_bus_dir().join("handoffs"))
        .into_iter().find(|s| s.project == project).map(|s| s.id);
    let mut chains = crate::lock_or_recover(&CHAINS);
    chains.retain(|c| c.snapshot.project != project);
    chains.push(ChainState { previous_id, snapshot: HandoffState {
        project: project.to_string(), id: format!("{project}-live"), state: "WRITING", reason: None, task: None, claimant_session_id: None,
    }});
}

#[tauri::command]
pub(crate) fn handoff_states() -> Vec<HandoffState> {
    let records = read_states(&crate::desktop_bus_dir().join("handoffs"));
    let mut chains = crate::lock_or_recover(&CHAINS);
    chains.retain(|chain| !records.iter().any(|record| record.project == chain.snapshot.project
        && Some(&record.id) != chain.previous_id.as_ref() && matches!(record.state, "RECAPPED" | "IDLE")));
    merge_states(records, &chains)
}

fn merge_states(mut records: Vec<HandoffState>, chains: &[ChainState]) -> Vec<HandoffState> {
    for chain in chains {
        let record = records.iter().find(|s| s.project == chain.snapshot.project);
        let successor = record.is_some_and(|s| Some(&s.id) != chain.previous_id.as_ref()
            && matches!(s.state, "CLAIMED" | "RECAPPED" | "FAILED" | "IDLE"));
        if successor && chain.snapshot.state != "FAILED" { continue; }
        records.retain(|s| s.project != chain.snapshot.project);
        records.push(chain.snapshot.clone());
    }
    records
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_and_claimant_come_from_read_only_handoff_metadata() {
        use serde_json::json;
        let mut record = json!({"state":{"task":"Structured task"},
            "summary":"## TASK\nRepair session switching\n## STATE\nWaiting",
            "claim":{"session_id":"successor"}, "consumedBy":{"session_id":"recapped-session"}});
        let before = record.clone();
        assert_eq!(handoff_task(&record).as_deref(), Some("Structured task"));
        assert_eq!(claimant_session(&record, "CLAIMED").as_deref(), Some("successor"));
        assert_eq!(claimant_session(&record, "RECAPPED").as_deref(), Some("recapped-session"));
        assert_eq!(claimant_session(&record, "IDLE"), None);
        assert_eq!(claimant_session(&record, "FAILED"), None);
        assert_eq!(record, before);
        record["state"]["task"] = json!(" ");
        for summary in ["## TASK\nRepair session switching\n## STATE\nWaiting",
            "**TASK**\n- Repair session switching", "TASK:\nRepair session switching",
            "## TASK (what we're doing + the goal)\nRepair session switching",
            "TASK: Repair session switching", "## TASK\n**Repair session switching**"] {
            record["summary"] = json!(summary);
            assert_eq!(handoff_task(&record).as_deref(), Some("Repair session switching"));
        }
        record["summary"] = json!("## TASK\n#17481 Repair session switching");
        assert_eq!(handoff_task(&record).as_deref(), Some("#17481 Repair session switching"));
        for summary in ["Raw operator text", "## TASK\n## STATE\nUnrelated state", "TASK:\nSTATE:\nUnrelated state"] {
            record["summary"] = json!(summary);
            assert_eq!(handoff_task(&record), None);
        }
    }

    #[test]
    fn records_survive_app_restart_and_latest_state_wins() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.agent-bus-out");
        let dir = root.join(format!("handoff-state-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("fixture directory");
        let file = dir.join("my-project-200.json");
        std::fs::write(dir.join("my-project-100.json"), r#"{"consumed":false}"#).expect("older record");
        std::fs::write(dir.join("recap-pending-123.json"), "{}").expect("stamp");
        for (body, expected) in [
            (r#"{"consumed":false,"trigger":"manual-baton","states":[{"state":"written"}]}"#, "WRITTEN"),
            (r#"{"consumed":false,"trigger":"manual-baton","states":[{"state":"ended"}]}"#, "ENDED"),
            (r#"{"consumed":false,"trigger":"manual-baton","states":[{"state":"opened"}]}"#, "OPENED"),
            (r#"{"consumed":false,"trigger":"manual-baton","states":[{"state":"failed","reason":"open refused"}]}"#, "FAILED"),
            (r#"{"consumed":false,"claim":{"session_id":"successor","expiresAt":301}}"#, "CLAIMED"),
            (r#"{"consumed":false,"claim":{"session_id":"successor","expiresAt":300}}"#, "IDLE"),
            (r#"{"consumed":true,"states":[{"state":"claimed"}]}"#, "RECAPPED"),
            (r#"{"consumed":true,"states":[{"state":"recapped"}]}"#, "RECAPPED"),
        ] {
            std::fs::write(&file, body).expect("handoff record");
            let states = read_states_at(&dir, 300);
            assert_eq!(states.len(), 1);
            assert_eq!(states[0].project, "my-project");
            assert_eq!(states[0].id, "my-project-200");
            assert_eq!(states[0].state, expected);
            if expected == "FAILED" { assert_eq!(states[0].reason.as_deref(), Some("open refused")); }
        }
        let task_record = serde_json::json!({
            "consumed": true,
            "consumedBy": { "session_id": "successor" },
            "summary": "## TASK\nRepair switching",
        });
        std::fs::write(&file, task_record.to_string()).expect("task record");
        let states = read_states_at(&dir, 300);
        let wire = serde_json::to_value(&states[0]).unwrap();
        assert_eq!(wire["task"], "Repair switching");
        assert_eq!(wire["claimantSessionId"], "successor");
        std::fs::remove_dir_all(&dir).expect("fixture cleanup");
    }

    #[test]
    fn legacy_consumed_and_retirement_fixtures_never_wait() {
        for (body, expected) in [
            (include_str!("fixtures/synthetic-handoffs/consumed-written.json"), "RECAPPED"),
            (include_str!("fixtures/synthetic-handoffs/consumed-claimed.json"), "RECAPPED"),
            (include_str!("fixtures/synthetic-handoffs/consumed-recapped.json"), "RECAPPED"),
            (include_str!("fixtures/synthetic-handoffs/idle-retired.json"), "IDLE"),
        ] {
            let mut record: serde_json::Value = serde_json::from_str(body).unwrap();
            assert_eq!(record_state(&record, 100, 110), expected);
            record["claim"] = serde_json::json!({"expiresAt": 900});
            assert_eq!(record_state(&record, 100, 110), expected);
        }
    }

    #[test]
    fn fresh_baton_and_claim_expiry_bound_waiting() {
        for trigger in ["manual-baton", "manual-cli", "handoff_now", "clicked", "countdown", "unattended"] {
            let record = serde_json::json!({"consumed":false,"trigger":trigger});
            assert_eq!(record_state(&record, 100, 699), "WRITTEN");
            assert_eq!(record_state(&record, 100, 700), "IDLE");
            assert_eq!(record_state(&record, 701, 700), "IDLE");
        }
        let mut record = serde_json::json!({"consumed":false,"trigger":"auto","claim":{"expiresAt":800}});
        assert_eq!(record_state(&record, 100, 799), "CLAIMED");
        assert_eq!(record_state(&record, 100, 800), "IDLE");
        record["consumed"] = serde_json::Value::Null;
        assert_eq!(record_state(&record, 100, 799), "IDLE");
    }

    #[test]
    fn live_chain_ignores_prior_recap_and_yields_to_its_successor_record() {
        let fixture = |id: &str, state| HandoffState {
            project: "p".into(), id: id.into(), state, reason: None, task: None, claimant_session_id: None,
        };
        let mut chain = ChainState { previous_id: Some("p-1".into()), snapshot: fixture("p-live", "ARMED") };
        let prior = merge_states(vec![fixture("p-1", "RECAPPED")], std::slice::from_ref(&chain));
        assert_eq!(prior[0].state, "ARMED");
        for state in ["WRITING", "WRITTEN", "ENDED", "OPENED"] {
            chain.snapshot.state = state;
            let live = merge_states(vec![fixture("p-2", "WRITTEN")], std::slice::from_ref(&chain));
            assert_eq!(live.len(), 1);
            assert_eq!(live[0].state, state);
        }
        for state in ["CLAIMED", "RECAPPED", "IDLE"] {
            let successor = merge_states(vec![fixture("p-2", state)], std::slice::from_ref(&chain));
            assert_eq!(successor[0].state, state);
        }
        chain.snapshot.state = "FAILED";
        chain.snapshot.reason = Some("kickoff refused".into());
        let failure = merge_states(vec![fixture("p-2", "CLAIMED")], &[chain]);
        assert_eq!(failure[0].state, "FAILED");
        assert_eq!(failure[0].reason.as_deref(), Some("kickoff refused"));
    }

}
