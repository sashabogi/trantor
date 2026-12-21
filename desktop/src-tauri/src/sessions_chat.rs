use serde_json::{json, Value};

// Live tails and history share the provider row boundary. Event-message mirrors are not messages:
// Codex also writes each displayed message as response_item, so counting both duplicates turns.
pub(crate) fn chat_row(row: Value) -> Value {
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
    result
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
