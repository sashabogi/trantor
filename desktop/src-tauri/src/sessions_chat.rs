use serde_json::{json, Value};

// Live tails and history share the provider row boundary. Event-message mirrors are not messages:
// Codex also writes each displayed message as response_item, so counting both duplicates turns.
pub(crate) fn chat_row(row: Value) -> Value {
    if matches!(row["type"].as_str(), Some("context.append_message" | "context.append_loop_event" | "profile.bind" | "turn.ended")) {
        return kimi_wire_row(&row);
    }
    let payload = &row["payload"];
    let mut result = match row["type"].as_str() {
        Some("response_item") => match payload["type"].as_str() {
            Some("message") => json!({"type": payload["role"], "message": {
                "role": payload["role"], "content": content(&payload["content"])}}),
            Some("function_call" | "custom_tool_call") => {
                let input = payload["arguments"].as_str().and_then(|s| serde_json::from_str::<Value>(s).ok())
                    .unwrap_or_else(|| json!({"input": payload["input"]}));
                json!({"type":"assistant", "message":{"content":[{
                    "type":"tool_use", "id":payload["call_id"], "name":payload["name"], "input":input}]}})
            }
            Some("function_call_output" | "custom_tool_call_output") => json!({"type":"user", "message":{"content":[{
                "type":"tool_result", "tool_use_id":payload["call_id"], "content":payload["output"]}]}}),
            _ => return Value::Null,
        },
        Some("session_meta") => json!({"type":"provider_meta", "model":payload["model"],
            "version":payload["cli_version"], "branch":payload["git"]["branch"]}),
        Some("turn_context") => json!({"type":"provider_meta", "model":payload["model"]}),
        Some("event_msg") => match payload["type"].as_str() {
            Some("task_complete" | "turn_aborted") => json!({"type":"system", "subtype":"turn_duration"}),
            Some("token_count") => json!({"type":"provider_meta", "tokens":payload["info"]["last_token_usage"]["total_tokens"],
                "window":payload["info"]["model_context_window"]}),
            _ => return Value::Null,
        },
        _ if row["role"].as_str().is_some_and(|role| matches!(role, "user" | "assistant")) && row.get("message").is_none() => {
            json!({"type":row["role"], "message":{"content":content(&row["content"])}})
        }
        _ => return row,
    };
    result["timestamp"] = row["timestamp"].clone();
    for key in ["isMeta", "promptSource"] {
        if let Some(value) = row.get(key).or_else(|| payload.get(key)) {
            result[key] = value.clone();
        }
    }
    result
}

fn kimi_wire_row(row: &Value) -> Value {
    if row["agentId"] != "main" { return Value::Null; }
    let event = &row["event"];
    let mut result = match row["type"].as_str() {
        Some("profile.bind") => json!({"type":"provider_meta", "model":row["modelAlias"]}),
        Some("turn.ended") => json!({"type":"system", "subtype":"turn_duration"}),
        Some("context.append_message") if row["message"]["role"] == "user" =>
            json!({"type":"user", "message":{"content":content(&row["message"]["content"])}}),
        Some("context.append_loop_event") => match event["type"].as_str() {
            Some("content.part") if event["part"]["type"] == "text" =>
                json!({"type":"assistant", "message":{"content":[event["part"].clone()]}}),
            Some("tool.call") => json!({"type":"assistant", "message":{"content":[{
                "type":"tool_use", "id":event["toolCallId"], "name":event["name"], "input":event["args"]}]}}),
            Some("tool.result") => json!({"type":"user", "message":{"content":[{
                "type":"tool_result", "tool_use_id":event["toolCallId"], "content":event["result"]["output"],
                "is_error":event["result"]["isError"]}]}}),
            _ => return Value::Null,
        },
        _ => return Value::Null,
    };
    result["kimi_timestamp_ms"] = row["time"].clone();
    result
}

pub(crate) fn chat_timestamp(row: &Value) -> Option<u64> {
    row["kimi_timestamp_ms"].as_u64().or_else(|| crate::transcript_facts::row_ts(row))
}

fn content(value: &Value) -> Value {
    let Some(parts) = value.as_array() else { return value.clone() };
    Value::Array(parts.iter().filter_map(|part| match part["type"].as_str() {
        Some("input_text" | "output_text" | "text") => Some(json!({"type":"text", "text":part["text"]})),
        _ => None,
    }).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_kimi_wire_shares_public_rows_with_live_chat() {
        let fixture = include_str!("../../../test/fixtures/handoff/kimi-wire.jsonl");
        let rows: Vec<Value> = fixture.lines().map(|line| chat_row(serde_json::from_str(line).unwrap())).collect();
        assert_eq!(rows[1]["type"], "provider_meta");
        assert_eq!(rows[2]["type"], "user");
        assert_eq!(rows[3]["message"]["content"][0]["type"], "tool_use");
        assert_eq!(rows[4]["message"]["content"][0]["is_error"], false);
        assert_eq!(rows[5]["type"], "assistant");
        assert_eq!(chat_timestamp(&rows[5]), Some(1800000005000));
        let mut foreign: Value = serde_json::from_str(fixture.lines().nth(5).unwrap()).unwrap();
        foreign["agentId"] = json!("worker");
        assert!(chat_row(foreign.clone()).is_null());
        foreign["agentId"] = json!("main");
        foreign["event"]["part"] = json!({"type":"think", "think":"private"});
        assert!(chat_row(foreign).is_null());
    }

    #[test]
    fn codex_messages_keep_roles_and_skip_duplicate_events() {
        let row = chat_row(json!({"type":"response_item", "timestamp":"2026-01-01T00:00:00Z", "payload":{
            "type":"message", "role":"user", "content":[{"type":"input_text", "text":"hello"}]}}));
        assert_eq!(row["type"], "user");
        assert_eq!(row["message"]["content"][0]["text"], "hello");
        assert!(chat_row(json!({"type":"event_msg", "payload":{"type":"user_message", "message":"hello"}})).is_null());
    }

    #[test]
    fn claude_is_unchanged_and_kimi_text_is_normalized() {
        let claude = json!({"type":"assistant", "message":{"content":"hello"}});
        assert_eq!(chat_row(claude.clone()), claude);
        let kimi = chat_row(json!({"role":"assistant", "content":[{"type":"text", "text":"hello"}]}));
        assert_eq!(kimi["type"], "assistant");
        assert_eq!(kimi["message"]["content"][0]["text"], "hello");
    }
}
