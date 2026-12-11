//! One-click AI account sign-in and local CLI credential auto-detection.
//!
//! lucent never runs its own OAuth client. "Se connecter avec …" opens the provider's official
//! CLI login (`claude auth login`, `codex login`, `gemini`) in a console; the browser flow writes
//! the CLI's credential file, which lucent watches and then reads:
//!
//! * Claude Code: `%USERPROFILE%\.claude\.credentials.json` (`claudeAiOauth.accessToken`).
//! * Codex CLI: `%USERPROFILE%\.codex\auth.json` (`tokens.access_token`).
//! * Gemini CLI: `%USERPROFILE%\.gemini\oauth_creds.json` (`access_token`).
//!
//! The files are only ever read. They belong to the CLIs: lucent never refreshes a token with their refresh
//! token nor writes them back, because a refresh rotates the single-use refresh token under the CLI's feet
//! (a race with a running Claude Code can sign it out) and would make lucent a second OAuth client. An expired
//! access token is reported, and the CLI refreshes it the next time it runs.
//!
//! Tokens stay in their files (owned by the CLIs) and in this process; only metrics leave it.

use std::path::PathBuf;
use std::time::{Duration, SystemTime};

use chrono::Utc;
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use crate::AppState;
use crate::storage::secrets;
use crate::win32::apps_enum;

/// Treat a token this close to its expiry as expired: a request would race the expiry.
const EXPIRY_SKEW_MS: i64 = 60_000;
/// What the AI usage widget shows when Claude Code's access token has expired (or was revoked).
pub const CLAUDE_CLI_EXPIRED: &str = "Claude Code sign-in expired. Open Claude Code once to refresh it";
/// How long a launched CLI login is watched for new credentials.
const LOGIN_WATCH: Duration = Duration::from_secs(10 * 60);

pub const LOGIN_PROVIDERS: &[&str] = &["claude", "chatgpt", "gemini"];

fn home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE").map(PathBuf::from)
}

pub fn credentials_path(provider: &str) -> Option<PathBuf> {
    let rel = match provider {
        "claude" => ".claude\\.credentials.json",
        "chatgpt" => ".codex\\auth.json",
        "gemini" => ".gemini\\oauth_creds.json",
        _ => return None,
    };
    home().map(|h| h.join(rel))
}

fn read_json(path: &PathBuf) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

fn str_at<'a>(v: &'a Value, pointer: &str) -> Option<&'a str> {
    v.pointer(pointer).and_then(|x| x.as_str()).filter(|s| !s.is_empty())
}

// ---------------------------------------------------------------------------------------------
// Claude Code credentials
// ---------------------------------------------------------------------------------------------

/// Usable access token from a parsed credentials file, if not (nearly) expired.
pub fn claude_valid_token(creds: &Value, now_ms: i64) -> Option<String> {
    let token = str_at(creds, "/claudeAiOauth/accessToken")?;
    let expires = creds.pointer("/claudeAiOauth/expiresAt").and_then(|v| v.as_i64()).unwrap_or(i64::MAX);
    (expires - EXPIRY_SKEW_MS > now_ms).then(|| token.to_string())
}

/// Claude Code's access token, read-only: `Ok(None)` = not signed in, `Err` = signed in but expired.
pub fn claude_cli_token() -> Result<Option<String>, String> {
    let Some(path) = credentials_path("claude") else { return Ok(None) };
    let Some(creds) = read_json(&path) else { return Ok(None) };
    claude_token_or_expired(&creds, Utc::now().timestamp_millis()).map(Some)
}

fn claude_token_or_expired(creds: &Value, now_ms: i64) -> Result<String, String> {
    claude_valid_token(creds, now_ms).ok_or_else(|| CLAUDE_CLI_EXPIRED.to_string())
}

// ---------------------------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatus {
    pub provider: String,
    pub connected: bool,
    /// "cli" (local CLI credentials), "manual" (a pasted secret) or "none".
    pub source: &'static str,
    pub cli_installed: bool,
    /// Plan / account hint shown next to « Connecté » (never a token).
    pub detail: Option<String>,
}

/// Do the CLI credentials carry something that can authenticate (or be refreshed)?
pub fn cli_signed_in(provider: &str, creds: &Value) -> bool {
    match provider {
        "claude" => str_at(creds, "/claudeAiOauth/refreshToken").is_some() || str_at(creds, "/claudeAiOauth/accessToken").is_some(),
        "chatgpt" => str_at(creds, "/tokens/access_token").is_some(),
        "gemini" => str_at(creds, "/refresh_token").is_some() || str_at(creds, "/access_token").is_some(),
        _ => false,
    }
}

const MANUAL_SECRETS: &[(&str, &[&str])] = &[
    ("claude", &["claude_oauth_token", "claude_session_key"]),
    ("chatgpt", &["chatgpt_access_token"]),
    ("gemini", &["gemini_oauth_token"]),
];

pub fn status(app: &AppHandle, provider: &str) -> AccountStatus {
    let state = app.state::<AppState>();
    let use_cli = state.settings.read().providers.use_local_cli_credentials;
    let creds = credentials_path(provider).and_then(|p| read_json(&p));
    let cli = use_cli && creds.as_ref().is_some_and(|c| cli_signed_in(provider, c));
    let names = secrets::names(&state.db);
    let manual = MANUAL_SECRETS
        .iter()
        .find(|(p, _)| *p == provider)
        .is_some_and(|(_, keys)| keys.iter().any(|k| names.iter().any(|n| n == k)));
    let detail = creds.as_ref().and_then(|c| match provider {
        "claude" => str_at(c, "/claudeAiOauth/subscriptionType").map(|s| format!("Claude {s}")),
        "chatgpt" => str_at(c, "/auth_mode").map(|s| s.to_string()),
        _ => None,
    });
    AccountStatus {
        provider: provider.to_string(),
        connected: cli || manual,
        source: if manual { "manual" } else if cli { "cli" } else { "none" },
        cli_installed: find_cli(provider).is_some(),
        detail: if cli { detail } else { None },
    }
}

// ---------------------------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------------------------

/// Look for an executable on PATH (plus a couple of per-user install dirs).
fn which(names: &[&str]) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    if let Some(h) = home() {
        dirs.push(h.join(".local\\bin"));
    }
    if let Some(ad) = std::env::var_os("APPDATA") {
        dirs.push(PathBuf::from(ad).join("npm"));
    }
    dirs.iter().flat_map(|d| names.iter().map(move |n| d.join(n))).find(|p| p.is_file())
}

fn find_cli(provider: &str) -> Option<PathBuf> {
    match provider {
        "claude" => which(&["claude.exe", "claude.cmd"]),
        "chatgpt" => which(&["codex.exe", "codex.cmd"]),
        "gemini" => which(&["gemini.exe", "gemini.cmd"]),
        _ => None,
    }
}

/// Command line run in the login console: the installed CLI, or its official npm package via npx.
pub fn login_command(provider: &str, cli: Option<&PathBuf>, has_npx: bool) -> Option<String> {
    let (args, package) = match provider {
        "claude" => ("auth login", "@anthropic-ai/claude-code"),
        "chatgpt" => ("login", "@openai/codex"),
        // The Gemini CLI signs in on first launch ("Login with Google").
        "gemini" => ("", "@google/gemini-cli"),
        _ => return None,
    };
    let base = match cli {
        Some(path) => format!("\"{}\"", path.display()),
        None if has_npx => format!("npx -y {package}"),
        None => return None,
    };
    Some(if args.is_empty() { base } else { format!("{base} {args}") })
}

fn modified(path: &PathBuf) -> Option<SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

/// Open the provider's CLI login in a console and watch its credential file. Emits
/// `account:connected` (and refreshes the provider) once new credentials land.
pub fn start_login(app: &AppHandle, provider: &str) -> Result<(), String> {
    if !LOGIN_PROVIDERS.contains(&provider) {
        return Err(format!("no sign-in flow for '{provider}'"));
    }
    let path = credentials_path(provider).ok_or("USERPROFILE is not set")?;
    let has_npx = which(&["npx.cmd", "npx.exe"]).is_some();
    let command = login_command(provider, find_cli(provider).as_ref(), has_npx)
        .ok_or("CLI introuvable : installez Node.js (npx) ou la CLI officielle du fournisseur")?;
    let title = match provider {
        "claude" => "Lucent - Claude",
        "chatgpt" => "Lucent - ChatGPT",
        _ => "Lucent - Gemini",
    };
    apps_enum::shell_open("cmd.exe", Some(&format!("/k title {title} & {command}")))?;

    let baseline = modified(&path);
    let app = app.clone();
    let provider = provider.to_string();
    tauri::async_runtime::spawn(async move {
        let started = std::time::Instant::now();
        while started.elapsed() < LOGIN_WATCH {
            tokio::time::sleep(Duration::from_secs(2)).await;
            let now = modified(&path);
            if now.is_none() || now == baseline {
                continue;
            }
            let Some(creds) = read_json(&path) else { continue };
            if !cli_signed_in(&provider, &creds) {
                continue;
            }
            enable_local_cli(&app);
            super::api_poller::refresh(&app, &provider).await;
            let _ = app.emit("account:connected", status(&app, &provider));
            return;
        }
    });
    Ok(())
}

/// Signing in through a CLI implies reading its credentials.
fn enable_local_cli(app: &AppHandle) {
    let state = app.state::<AppState>();
    let settings = {
        let mut s = state.settings.write();
        if s.providers.use_local_cli_credentials {
            return;
        }
        s.providers.use_local_cli_credentials = true;
        let _ = s.save(&state.db);
        s.clone()
    };
    let _ = app.emit("settings:changed", &settings);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn creds(expires_at: i64) -> Value {
        json!({ "claudeAiOauth": {
            "accessToken": "old-access", "refreshToken": "old-refresh", "expiresAt": expires_at,
            "scopes": ["user:inference", "user:profile"], "subscriptionType": "max", "rateLimitTier": "default_claude_max_20x"
        }})
    }

    #[test]
    fn valid_tokens_are_used_until_shortly_before_expiry() {
        let now = 1_700_000_000_000;
        assert_eq!(claude_valid_token(&creds(now + 3_600_000), now).as_deref(), Some("old-access"));
        assert_eq!(claude_valid_token(&creds(now + 30_000), now), None, "inside the refresh skew");
        assert_eq!(claude_valid_token(&creds(now - 1), now), None);
        assert_eq!(claude_valid_token(&json!({}), now), None);
    }

    #[test]
    fn an_expired_cli_token_is_reported_never_refreshed() {
        let now = 1_700_000_000_000;
        assert_eq!(claude_token_or_expired(&creds(now + 3_600_000), now).as_deref(), Ok("old-access"));
        assert_eq!(claude_token_or_expired(&creds(now - 1), now), Err(CLAUDE_CLI_EXPIRED.to_string()));
        // Nothing in this module can write the CLI's file any more.
        let source = include_str!("accounts.rs");
        for forbidden in ["fs::write", "fs::rename", "grant_type", "oauth/token"] {
            assert!(!source.split("#[cfg(test)]").next().unwrap().contains(forbidden), "{forbidden} is back");
        }
    }

    #[test]
    fn sign_in_detection_per_cli_format() {
        assert!(cli_signed_in("claude", &creds(0)));
        assert!(cli_signed_in("chatgpt", &json!({ "tokens": { "access_token": "a" } })));
        assert!(!cli_signed_in("chatgpt", &json!({ "OPENAI_API_KEY": null })));
        assert!(cli_signed_in("gemini", &json!({ "refresh_token": "r" })));
        assert!(!cli_signed_in("gemini", &json!({ "access_token": "" })));
        assert!(!cli_signed_in("grok", &json!({ "access_token": "a" })));
    }

    #[test]
    fn login_commands_use_the_official_clis() {
        let exe = PathBuf::from(r"C:\Users\me\.local\bin\claude.exe");
        assert_eq!(login_command("claude", Some(&exe), false).unwrap(), r#""C:\Users\me\.local\bin\claude.exe" auth login"#);
        assert_eq!(login_command("chatgpt", None, true).unwrap(), "npx -y @openai/codex login");
        assert_eq!(login_command("gemini", None, true).unwrap(), "npx -y @google/gemini-cli");
        assert!(login_command("chatgpt", None, false).is_none());
        assert!(login_command("stripe", None, true).is_none());
    }
}
