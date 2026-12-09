// #14755: a preview chip outlives its server unless something asks whether the origin still answers.
// The webview CSP blocks fetch to arbitrary dev ports, so the probe is a TCP connect done here, and only
// to loopback: the chip names a server on this Mac, and the command must not become a port scanner.
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_millis(750);

fn loopback_addrs(host: &str, port: u16) -> Option<Vec<SocketAddr>> {
    let host = host.trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    match host.as_str() {
        "localhost" => Some(vec![SocketAddr::from(([127, 0, 0, 1], port)), SocketAddr::from(([0u16, 0, 0, 0, 0, 0, 0, 1], port))]),
        "127.0.0.1" => Some(vec![SocketAddr::from(([127, 0, 0, 1], port))]),
        "::1" => Some(vec![SocketAddr::from(([0u16, 0, 0, 0, 0, 0, 0, 1], port))]),
        _ => None,
    }
}

fn origin_answers(host: &str, port: u16) -> Result<bool, String> {
    let addrs = loopback_addrs(host, port).ok_or_else(|| format!("{host} is not a loopback host"))?;
    Ok(addrs.iter().any(|addr| TcpStream::connect_timeout(addr, CONNECT_TIMEOUT).is_ok()))
}

#[tauri::command]
pub async fn preview_origin_alive(host: String, port: u16) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || origin_answers(&host, port))
        .await
        .map_err(|error| format!("preview probe task failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn answers_while_listening_and_not_when_bound_only() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        assert_eq!(origin_answers("127.0.0.1", port), Ok(true));
        assert_eq!(origin_answers("localhost", port), Ok(true));
        // #14849: reserve the non-listening port so parallel tests cannot bind and answer it.
        let reserved = tokio::net::TcpSocket::new_v4().expect("socket");
        reserved.bind("127.0.0.1:0".parse().expect("loopback addr")).expect("bind without listen");
        let reserved_port = reserved.local_addr().expect("reserved addr").port();
        assert_eq!(origin_answers("127.0.0.1", reserved_port), Ok(false));
        drop(reserved);
    }

    #[test]
    fn refuses_non_loopback_hosts() {
        assert!(origin_answers("example.com", 80).is_err());
        assert!(origin_answers("10.0.0.1", 80).is_err());
    }
}
