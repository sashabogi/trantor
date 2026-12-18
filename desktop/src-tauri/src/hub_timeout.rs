use std::time::Duration;

pub fn request_timeout(method: &str, path: &str) -> Duration {
    let route = path.split('?').next().unwrap_or(path);
    let bulk_read = method.eq_ignore_ascii_case("GET") && matches!(route, "/tasks" | "/session/chat");
    let chat_publish = method.eq_ignore_ascii_case("POST") && route == "/session/chat";
    Duration::from_secs(if bulk_read || chat_publish { 60 } else { 20 })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slow_board_and_chat_transfers_get_a_bounded_longer_budget() {
        for (method, path) in [("GET", "/tasks?project=p&since=rev"), ("GET", "/session/chat?project=p"), ("POST", "/session/chat")] {
            assert_eq!(request_timeout(method, path), Duration::from_secs(60));
        }
    }

    #[test]
    fn commands_and_unrelated_reads_keep_the_existing_deadline() {
        for (method, path) in [("POST", "/session/prompt"), ("GET", "/health"), ("POST", "/task/update"), ("GET", "/tasks/other")] {
            assert_eq!(request_timeout(method, path), Duration::from_secs(20));
        }
    }
}
