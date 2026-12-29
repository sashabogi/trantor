import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

const rustupHome = process.env.RUSTUP_HOME || join(userInfo().homedir, ".rustup");
const cargoHome = process.env.CARGO_HOME || join(userInfo().homedir, ".cargo");
await import("../isolate-bus.mjs");
const env = { ...process.env, RUSTUP_HOME: rustupHome, CARGO_HOME: cargoHome };
const cargo = spawnSync("cargo", ["--version"], { env, encoding: "utf8" });
if (cargo.error && cargo.error.code !== "ENOENT") throw cargo.error;
if (cargo.status !== 0) {
  console.log("test-chat-delta skipped: cargo not installed or Rust toolchain unavailable");
  process.exit(0);
}
// Compile the production publisher with inert transcript types; this drill cannot call herdr.
const root = fileURLToPath(new URL("../../", import.meta.url));
const publisher = readFileSync(join(root, "desktop/src-tauri/src/remote.rs"), "utf8");
const beside = name => readFileSync(join(root, "desktop/src-tauri/src", name), "utf8");
function section(start, end, source = publisher) {
  const from = source.indexOf(start), to = source.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`publisher boundary missing: ${start}`);
  return source.slice(from, to);
}
const dir = mkdtempSync(join(tmpdir(), "chat-delta-"));
mkdirSync(join(dir, "src"));
writeFileSync(join(dir, "Cargo.toml"), `[package]
name = "chat-delta-drill"
version = "0.0.0"
edition = "2021"
[dependencies]
regex = "1"
serde = { version = "1", features = ["derive"] }
serde_json = "1"
url = "2"
tokio = { version = "1", features = ["rt", "macros"] }
`);
writeFileSync(join(dir, "src/lib.rs"), `#![allow(dead_code, unused_imports)]
use serde_json::{json, Value};
use std::{collections::VecDeque, path::{Path, PathBuf}, sync::{Mutex, atomic::{AtomicBool, Ordering}}};
mod reqwest { pub use url::Url; }
mod chat {
    #[derive(Default)] pub struct ChatMeta { pub model: Option<String>, pub context: Option<serde_json::Value>, pub turn_started: Option<u64> }
    #[derive(Default)] pub struct TranscriptTail { pub byte_offset: u64, pub carried: Carried }
    #[derive(Default)] pub struct Carried;
    impl TranscriptTail {
        pub fn read_new_lines(&mut self, _: &std::path::Path) -> std::io::Result<((), Vec<String>, usize)> { Ok(((), vec![], 0)) }
    }
    pub struct ChatToolResult { pub tool_id: String, pub ok: bool, pub preview: String, pub exit_code: Option<i32>, pub duration_ms: Option<u64> }
    #[derive(serde::Serialize)] pub struct Block { pub kind: String, pub tool: Option<String> }
    #[derive(serde::Serialize)] pub struct Turn { pub blocks: Vec<Block> }
    pub struct Snapshot { pub meta: ChatMeta, pub turns: Vec<Turn>, pub results: Vec<ChatToolResult> }
    pub fn read_context_window() -> Option<u64> { None }
    pub fn decode_carried_chat_lines(_: Vec<String>, _: usize, _: Option<u64>, _: &mut Carried) -> Snapshot {
        Snapshot { meta: ChatMeta::default(), turns: vec![], results: vec![] }
    }
    pub fn merge_chat_meta(_: &mut ChatMeta, _: ChatMeta) {}
}
mod panes {
${section("fn secret_patterns()", "/// Prompt text as the hub takes it", beside("panes.rs"))}
}
mod api_retry {
    use serde::Serialize;
${section("#[derive(Debug, Clone, Copy", "/// The characters", beside("api_retry.rs"))}
}
use api_retry::Retry;
mod transcript_facts {
${section("pub(crate) fn bash_exit_code(", "#[cfg(test)]", beside("transcript_facts.rs"))}
}
${section("const WINDOW:", ";\n")};
${section("fn epoch_millis()", "fn pane_blocked(")}
${section("const PUBLISH_BYTES:", "const CLAIM_RENEW_INTERVAL:")}
${section("trait Hub {", "struct LiveHub")}
${section("fn require_ok(", "// #12161:")}
${section("#[derive(Default)]\nstruct Mirror", "impl Mirror {")}
impl Mirror {
${section("    fn reconnected(", "    fn read(")}
${section("    fn read(", "\n    }\n")}
    }
${section("    fn outgoing(", "#[derive(Debug)]\nenum RelayEvent")}
#[cfg(test)]
#[path = ${JSON.stringify(join(root, "desktop/src-tauri/src/remote_delta_tests.rs"))}]
mod delta_tests;
`);
// The local crate cache may lack these crates (a fresh CI runner): fetch them once, and skip
// only when neither the cache nor the network can resolve them.
const manifest = ["--manifest-path", join(dir, "Cargo.toml")];
if (spawnSync("cargo", ["generate-lockfile", "--offline", ...manifest], { env, encoding: "utf8" }).status !== 0 &&
    spawnSync("cargo", ["fetch", ...manifest], { env, encoding: "utf8" }).status !== 0) {
  console.log("test-chat-delta skipped: serde_json/url/tokio not in the crate cache and not fetchable");
  process.exit(0);
}
const child = spawn("cargo", ["test", "--offline", "--manifest-path", join(dir, "Cargo.toml"), "--", "--test-threads=1",
  // Reads a real transcript, which the stand-in above doesn't; the app's own cargo suite runs it.
  "--skip", "late_tool_result_republishes_its_turn"], {
  stdio: "inherit", env: { ...env,
    CARGO_TARGET_DIR: join(root, ".agent-bus-out/chat-delta-target") },
});
child.on("error", error => { console.error(error.message); process.exitCode = 1; });
child.on("exit", code => { process.exitCode = code ?? 1; });
