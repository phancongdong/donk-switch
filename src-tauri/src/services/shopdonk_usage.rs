//! ShopDonk Gateway live usage synchronization and Donk Switch update checker.
//!
//! Reads configured ShopDonk API keys across all 19 supported apps, deduplicates
//! them by SHA-256 digest (never exposing raw credentials to the frontend or logs),
//! and fetches authoritative quota, balance, today spend, hourly/daily charts,
//! and per-request logs directly from `https://shopdonk.com/api/token/usage-logs`
//! (with automatic fallback to `/api/token/check`).

use crate::app_config::AppType;
use crate::database::Database;
use crate::services::balance::is_shopdonk_base_url;
use crate::services::usage_http::{send_for_json, JsonReply};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::time::Duration;

const DEFAULT_SHOPDONK_ORIGIN: &str = "https://shopdonk.com";
const DEFAULT_GITHUB_LATEST_URL: &str =
    "https://api.github.com/repos/phancongdong/donk-switch/releases/latest";

pub(crate) fn shopdonk_origin() -> String {
    std::env::var("DONK_SWITCH_SHOPDONK_ORIGIN")
        .ok()
        .map(|v| v.trim().trim_end_matches('/').to_string())
        .filter(|v| v.starts_with("https://") || v.starts_with("http://127.0.0.1") || v.starts_with("http://localhost"))
        .unwrap_or_else(|| DEFAULT_SHOPDONK_ORIGIN.to_string())
}

fn key_digest_id(api_key: &str) -> String {
    let digest = Sha256::digest(api_key.as_bytes());
    let mut hex = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

pub(crate) fn mask_api_key(api_key: &str) -> String {
    let trimmed = api_key.trim();
    if trimmed.len() <= 10 {
        return "***".to_string();
    }
    let prefix_len = if trimmed.starts_with("sd_ai_") { 6 } else { 4 };
    let suffix = &trimmed[trimmed.len() - 4..];
    format!("{}...{}", &trimmed[..prefix_len], suffix)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShopDonkKeyDescriptor {
    pub key_id: String,
    pub key_masked: String,
    pub provider_names: Vec<String>,
    pub apps: Vec<String>,
    pub is_active: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct DiscoveredShopDonkKey {
    pub descriptor: ShopDonkKeyDescriptor,
    pub raw_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShopDonkSyncedUsageResponse {
    pub has_keys: bool,
    pub keys: Vec<ShopDonkKeyDescriptor>,
    pub selected_key_id: Option<String>,
    pub synced_at: String,
    pub source: String,
    pub fallback_summary_only: bool,
    pub data: Option<Value>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DonkSwitchUpdateInfo {
    pub current_version: String,
    pub available_version: String,
    pub has_update: bool,
    pub tag: String,
    pub notes_vi: String,
    pub notes_en: String,
    pub setup_url: String,
    pub portable_url: String,
    pub release_url: String,
    pub guide_url: String,
    pub published_at: Option<String>,
}

/// Discover all ShopDonk API keys configured across all apps, deduplicated by digest.
pub(crate) fn discover_shopdonk_keys(db: &Database) -> Vec<DiscoveredShopDonkKey> {
    let mut by_id: BTreeMap<String, DiscoveredShopDonkKey> = BTreeMap::new();

    for app_type in AppType::all() {
        let rows = match db.get_provider_rows(&app_type) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let current_id = db.get_current_provider(&app_type).ok().flatten();
        let app_id = app_type.as_str().to_string();

        for (provider_id, provider) in rows.readable {
            let (base_url, api_key) = provider.resolve_usage_credentials(&app_type);
            let trimmed_key = api_key.trim();
            if trimmed_key.is_empty() || !is_shopdonk_base_url(&base_url) {
                continue;
            }
            let key_id = key_digest_id(trimmed_key);
            let is_current = current_id.as_deref() == Some(provider_id.as_str());
            let entry = by_id.entry(key_id.clone()).or_insert_with(|| {
                DiscoveredShopDonkKey {
                    descriptor: ShopDonkKeyDescriptor {
                        key_id,
                        key_masked: mask_api_key(trimmed_key),
                        provider_names: Vec::new(),
                        apps: Vec::new(),
                        is_active: false,
                    },
                    raw_key: trimmed_key.to_string(),
                }
            });
            let pname = provider.name.trim();
            if !pname.is_empty() && !entry.descriptor.provider_names.iter().any(|n| n == pname) {
                entry.descriptor.provider_names.push(pname.to_string());
            }
            if !entry.descriptor.apps.iter().any(|a| a == &app_id) {
                entry.descriptor.apps.push(app_id.clone());
            }
            if is_current {
                entry.descriptor.is_active = true;
            }
        }
    }

    let mut list: Vec<DiscoveredShopDonkKey> = by_id.into_values().collect();
    list.sort_by(|a, b| {
        b.descriptor
            .is_active
            .cmp(&a.descriptor.is_active)
            .then_with(|| a.descriptor.key_id.cmp(&b.descriptor.key_id))
    });
    list
}

/// Fetch live usage logs + authoritative quota from ShopDonk, with automatic
/// fallback to `/api/token/check` if `/api/token/usage-logs` is unavailable.
pub(crate) async fn fetch_shopdonk_usage_logs_at(
    origin: &str,
    api_key: &str,
    days: u32,
    limit: u32,
    model: Option<&str>,
    tz_offset_minutes: i32,
) -> Result<(Value, bool), String> {
    let origin = origin.trim_end_matches('/');
    let clean_days = days.min(90);
    let clean_limit = limit.clamp(1, 200);
    let clean_tz = tz_offset_minutes.clamp(-720, 840);

    let mut logs_url = format!(
        "{origin}/api/token/usage-logs?days={clean_days}&limit={clean_limit}&tz_offset={clean_tz}"
    );
    if let Some(m) = model.map(str::trim).filter(|m| !m.is_empty()) {
        let encoded: String = url::form_urlencoded::byte_serialize(m.as_bytes()).collect();
        logs_url.push_str("&model=");
        logs_url.push_str(&encoded);
    }

    let client = crate::proxy::http_client::get();
    let req = client
        .get(&logs_url)
        .header("Authorization", format!("Bearer {api_key}"))
        .header("Accept", "application/json")
        .timeout(Duration::from_secs(15));

    match send_for_json(req).await {
        Ok(JsonReply::Body(body)) => {
            if body.get("success").and_then(Value::as_bool) == Some(true) {
                if let Some(data) = body.get("data").filter(|v| v.is_object()) {
                    return Ok((data.clone(), false));
                }
            }
            let err_msg = body
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("Unable to parse ShopDonk usage logs")
                .to_string();
            // Fallback to /api/token/check if logs endpoint returned unexpected envelope
            if let Ok(check_data) = fetch_shopdonk_check_only_at(origin, api_key, clean_days, clean_tz).await {
                return Ok((check_data, true));
            }
            Err(err_msg)
        }
        Ok(JsonReply::Denied(status)) => Err(format!("API key authentication failed (HTTP {status})")),
        Ok(JsonReply::Failed(_)) => {
            // Older server without /api/token/usage-logs -> fallback to /api/token/check
            let check_data = fetch_shopdonk_check_only_at(origin, api_key, clean_days, clean_tz).await?;
            Ok((check_data, true))
        }
        Err(net_err) => Err(net_err),
    }
}

async fn fetch_shopdonk_check_only_at(
    origin: &str,
    api_key: &str,
    days: u32,
    tz_offset_minutes: i32,
) -> Result<Value, String> {
    let client = crate::proxy::http_client::get();
    let req = client
        .get(format!("{origin}/api/token/check"))
        .header("Authorization", format!("Bearer {api_key}"))
        .header("Accept", "application/json")
        .timeout(Duration::from_secs(15));

    match send_for_json(req).await? {
        JsonReply::Body(body) => {
            if body.get("success").and_then(Value::as_bool) != Some(true) {
                return Err(body
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("ShopDonk key check failed")
                    .to_string());
            }
            let data = body
                .get("data")
                .filter(|v| v.is_object())
                .ok_or_else(|| "Missing ShopDonk key data".to_string())?;
            let is_wallet = data.get("billing_mode").and_then(Value::as_str) == Some("shop_wallet_vnd");
            let currency = if is_wallet { "VND" } else { "USD" };
            let usage = data.get("usage").cloned().unwrap_or(Value::Null);
            let in_t = usage.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
            let out_t = usage.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
            let cr_t = usage.get("cache_read_tokens").and_then(Value::as_u64).unwrap_or(0);
            let cw_t = usage.get("cache_write_tokens").and_then(Value::as_u64).unwrap_or(0);
            let tot_t = usage
                .get("total_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(in_t + out_t + cr_t + cw_t);
            let cacheable = in_t + cr_t + cw_t;
            let hit_rate = if cacheable > 0 {
                (cr_t as f64) / (cacheable as f64)
            } else {
                0.0
            };
            let total_cost = if is_wallet {
                let vnd = data.get("vnd_quota");
                if days == 1 {
                    vnd.and_then(|v| v.get("today_used_vnd")).and_then(Value::as_f64).unwrap_or(0.0)
                } else {
                    vnd.and_then(|v| v.get("key_used_vnd")).and_then(Value::as_f64).unwrap_or(0.0)
                }
            } else {
                let usd = data.get("usd_quota");
                if days == 1 {
                    usd.and_then(|u| u.get("today_used_usd"))
                        .or_else(|| usd.and_then(|u| u.get("used_usd")))
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0)
                } else {
                    usd.and_then(|u| u.get("used_usd")).and_then(Value::as_f64).unwrap_or(0.0)
                }
            };
            Ok(serde_json::json!({
                "ok": true,
                "source": "shopdonk_check_fallback",
                "billing_mode": data.get("billing_mode").cloned().unwrap_or(Value::String("startup_usd".to_string())),
                "currency": currency,
                "status": data.get("status").cloned().unwrap_or(Value::String("ACTIVE".to_string())),
                "key_masked": data.get("key_masked").cloned().unwrap_or(Value::String(mask_api_key(api_key))),
                "plan_name": data.get("local_delivery")
                    .and_then(|l| l.get("plan_name"))
                    .or_else(|| data.get("plan_name"))
                    .cloned()
                    .unwrap_or(Value::String("ShopDonk API".to_string())),
                "observed_at": data.get("observed_at").cloned().unwrap_or(Value::Null),
                "tz_offset_minutes": tz_offset_minutes,
                "days": days,
                "usd_quota": data.get("usd_quota").cloned().unwrap_or(Value::Null),
                "vnd_quota": data.get("vnd_quota").cloned().unwrap_or(Value::Null),
                "local_delivery": data.get("local_delivery").cloned().unwrap_or(Value::Null),
                "lifetime_usage": usage.clone(),
                "period_summary": {
                    "days": days,
                    "currency": currency,
                    "requests": usage.get("requests").and_then(Value::as_u64).unwrap_or(0),
                    "settled_requests": usage.get("settled_requests").and_then(Value::as_u64).unwrap_or(0),
                    "failures": usage.get("failures").and_then(Value::as_u64).unwrap_or(0),
                    "input_tokens": in_t,
                    "output_tokens": out_t,
                    "cache_read_tokens": cr_t,
                    "cache_write_tokens": cw_t,
                    "total_tokens": tot_t,
                    "cache_hit_rate": hit_rate,
                    "total_cost": total_cost,
                },
                "hourly": [],
                "daily": [],
                "by_model": usage.get("by_model").cloned().unwrap_or_else(|| Value::Array(vec![])),
                "items": [],
                "next_cursor": null,
                "has_more": false,
            }))
        }
        JsonReply::Denied(status) => Err(format!("API key authentication failed (HTTP {status})")),
        JsonReply::Failed(msg) => Err(msg),
    }
}

pub(crate) fn parse_semver_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    let cleaned = raw.trim().trim_start_matches('v');
    let core = cleaned.split('-').next()?.split('+').next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub(crate) fn is_newer_version(current: &str, candidate: &str) -> bool {
    match (parse_semver_tuple(current), parse_semver_tuple(candidate)) {
        (Some(cur), Some(cand)) => cand > cur,
        _ => false,
    }
}

pub(crate) async fn check_donk_switch_update_at(
    primary_url: &str,
    github_fallback_url: Option<&str>,
    current_version: &str,
) -> Result<DonkSwitchUpdateInfo, String> {
    let client = crate::proxy::http_client::get();
    let primary_req = client
        .get(primary_url)
        .header("Accept", "application/json")
        .header("User-Agent", format!("Donk-Switch/{current_version}"))
        .timeout(Duration::from_secs(12));

    if let Ok(JsonReply::Body(body)) = send_for_json(primary_req).await {
        if let Some(info) = parse_shopdonk_latest_release(&body, current_version) {
            return Ok(info);
        }
    }

    if let Some(gh_url) = github_fallback_url {
        let gh_req = client
            .get(gh_url)
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", format!("Donk-Switch/{current_version}"))
            .timeout(Duration::from_secs(12));
        if let Ok(JsonReply::Body(body)) = send_for_json(gh_req).await {
            if let Some(info) = parse_github_latest_release(&body, current_version) {
                return Ok(info);
            }
        }
    }

    Err("Unable to check Donk Switch updates right now".to_string())
}

pub(crate) async fn check_donk_switch_update() -> Result<DonkSwitchUpdateInfo, String> {
    let current = env!("CARGO_PKG_VERSION");
    let primary = format!("{}/api/donk-switch/latest", shopdonk_origin());
    check_donk_switch_update_at(&primary, Some(DEFAULT_GITHUB_LATEST_URL), current).await
}

fn parse_shopdonk_latest_release(body: &Value, current_version: &str) -> Option<DonkSwitchUpdateInfo> {
    let data = if body.get("success").and_then(Value::as_bool) == Some(true) {
        body.get("data")?
    } else {
        body
    };
    let version = data.get("version").and_then(Value::as_str)?.trim();
    if version.is_empty() {
        return None;
    }
    let tag = data
        .get("tag")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("v{version}-donk"));
    let release_url = data
        .get("release_url")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!("https://github.com/phancongdong/donk-switch/releases/tag/{tag}")
        });
    let setup_url = data
        .get("setup_url")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!(
                "https://github.com/phancongdong/donk-switch/releases/download/{tag}/Donk.Switch_{version}_x64-setup.exe"
            )
        });
    let portable_url = data
        .get("portable_url")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!(
                "https://github.com/phancongdong/donk-switch/releases/download/{tag}/Donk-Switch-Portable-{version}.exe"
            )
        });
    let guide_url = data
        .get("guide_url")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| "https://shopdonk.com/doc/donk-switch".to_string());
    let notes_vi = data
        .get("notes_vi")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let notes_en = data
        .get("notes_en")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let published_at = data
        .get("published_at")
        .and_then(Value::as_str)
        .map(str::to_string);

    Some(DonkSwitchUpdateInfo {
        current_version: current_version.to_string(),
        available_version: version.to_string(),
        has_update: is_newer_version(current_version, version),
        tag,
        notes_vi,
        notes_en,
        setup_url,
        portable_url,
        release_url,
        guide_url,
        published_at,
    })
}

fn parse_github_latest_release(body: &Value, current_version: &str) -> Option<DonkSwitchUpdateInfo> {
    let tag = body.get("tag_name").and_then(Value::as_str)?.trim();
    let version = tag
        .trim_start_matches('v')
        .split('-')
        .next()
        .unwrap_or("")
        .trim();
    if version.is_empty() {
        return None;
    }
    let release_url = body
        .get("html_url")
        .and_then(Value::as_str)
        .unwrap_or("https://github.com/phancongdong/donk-switch/releases/latest")
        .to_string();
    let mut setup_url = format!(
        "https://github.com/phancongdong/donk-switch/releases/download/{tag}/Donk.Switch_{version}_x64-setup.exe"
    );
    let mut portable_url = format!(
        "https://github.com/phancongdong/donk-switch/releases/download/{tag}/Donk-Switch-Portable-{version}.exe"
    );
    if let Some(assets) = body.get("assets").and_then(Value::as_array) {
        for asset in assets {
            let name = asset.get("name").and_then(Value::as_str).unwrap_or("");
            let dl = asset
                .get("browser_download_url")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !dl.is_empty() {
                if name.ends_with("-setup.exe") {
                    setup_url = dl.to_string();
                } else if name.contains("Portable") && name.ends_with(".exe") {
                    portable_url = dl.to_string();
                }
            }
        }
    }
    let notes = body
        .get("body")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    Some(DonkSwitchUpdateInfo {
        current_version: current_version.to_string(),
        available_version: version.to_string(),
        has_update: is_newer_version(current_version, version),
        tag: tag.to_string(),
        notes_vi: notes.clone(),
        notes_en: notes,
        setup_url,
        portable_url,
        release_url,
        guide_url: "https://shopdonk.com/doc/donk-switch".to_string(),
        published_at: body
            .get("published_at")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::sync::{Arc, Mutex, Once};

    fn ensure_no_proxy() {
        static ONCE: Once = Once::new();
        ONCE.call_once(|| {
            std::env::set_var("NO_PROXY", "127.0.0.1,localhost");
            std::env::set_var("no_proxy", "127.0.0.1,localhost");
        });
    }

    fn http_json(status: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    fn spawn_mock_server(responses: Vec<String>) -> (String, Arc<Mutex<Vec<String>>>, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let captured = Arc::new(Mutex::new(Vec::new()));
        let cap_clone = captured.clone();
        let handle = std::thread::spawn(move || {
            for resp in responses {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    cap_clone
                        .lock()
                        .unwrap()
                        .push(String::from_utf8_lossy(&buf[..n]).into_owned());
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                }
            }
        });
        (format!("http://127.0.0.1:{port}"), captured, handle)
    }

    #[test]
    fn semver_comparison_handles_donk_suffix() {
        assert!(is_newer_version("4.0.61", "4.0.62"));
        assert!(is_newer_version("4.0.61", "v4.0.62-donk"));
        assert!(!is_newer_version("4.0.62", "4.0.62"));
        assert!(!is_newer_version("4.0.62", "4.0.61"));
        assert!(is_newer_version("4.0.62", "4.1.0"));
    }

    #[test]
    fn mask_api_key_hides_middle() {
        assert_eq!(mask_api_key("sd_ai_1234567890abcdef"), "sd_ai_...cdef");
        assert_eq!(mask_api_key("sk-abcdefghijkl9999"), "sk-a...9999");
        assert_eq!(mask_api_key("short"), "***");
    }

    #[tokio::test]
    async fn fetches_shopdonk_usage_logs_and_falls_back_to_check() {
        ensure_no_proxy();
        let logs_body = serde_json::json!({
            "success": true,
            "data": {
                "ok": true,
                "billing_mode": "startup_usd",
                "currency": "USD",
                "status": "ACTIVE",
                "usd_quota": {
                    "total_usd": 240.0,
                    "used_usd": 111.75,
                    "remaining_usd": 128.25,
                    "today_used_usd": 24.0
                },
                "period_summary": {
                    "days": 1,
                    "currency": "USD",
                    "requests": 2,
                    "settled_requests": 2,
                    "total_cost": 24.0
                },
                "items": [{"request_id": "rq_1", "model": "gemini-4-hydrogen", "charged_usd": "15.00"}]
            }
        })
        .to_string();

        let (origin, captured, handle) = spawn_mock_server(vec![http_json("200 OK", &logs_body)]);
        let (data, is_fallback) =
            fetch_shopdonk_usage_logs_at(&origin, "sd_ai_testkey1234", 1, 50, None, 420)
                .await
                .expect("logs ok");
        handle.join().unwrap();

        assert!(!is_fallback);
        assert_eq!(data["usd_quota"]["used_usd"], 111.75);
        assert_eq!(data["items"].as_array().unwrap().len(), 1);
        let req = &captured.lock().unwrap()[0];
        assert!(req.contains("GET /api/token/usage-logs?days=1&limit=50&tz_offset=420 "));
        assert!(req.contains("authorization: Bearer sd_ai_testkey1234") || req.contains("Authorization: Bearer sd_ai_testkey1234"));

        // Now verify automatic fallback to /api/token/check when /api/token/usage-logs returns 404
        let check_body = serde_json::json!({
            "success": true,
            "data": {
                "ok": true,
                "billing_mode": "startup_usd",
                "status": "ACTIVE",
                "usd_quota": {"total_usd": 240.0, "used_usd": 111.75, "remaining_usd": 128.25, "today_used_usd": 12.5},
                "usage": {"requests": 50, "settled_requests": 49, "input_tokens": 1000, "output_tokens": 200, "cache_read_tokens": 9000, "cache_write_tokens": 0}
            }
        })
        .to_string();
        let (origin2, _, handle2) = spawn_mock_server(vec![
            http_json("404 Not Found", r#"{"error":"not found"}"#),
            http_json("200 OK", &check_body),
        ]);
        let (fallback_data, was_fallback) =
            fetch_shopdonk_usage_logs_at(&origin2, "sd_ai_testkey1234", 1, 50, None, 420)
                .await
                .expect("fallback ok");
        handle2.join().unwrap();
        assert!(was_fallback);
        assert_eq!(fallback_data["usd_quota"]["remaining_usd"], 128.25);
        assert_eq!(fallback_data["period_summary"]["total_cost"], 12.5);
    }

    #[tokio::test]
    async fn update_checker_reads_shopdonk_latest_release() {
        ensure_no_proxy();
        let body = serde_json::json!({
            "success": true,
            "data": {
                "version": "4.0.62",
                "tag": "v4.0.62-donk",
                "notes_vi": "Đồng bộ hạn mức ShopDonk",
                "notes_en": "Live ShopDonk quota sync",
                "setup_url": "https://github.com/phancongdong/donk-switch/releases/download/v4.0.62-donk/Donk.Switch_4.0.62_x64-setup.exe",
                "portable_url": "https://github.com/phancongdong/donk-switch/releases/download/v4.0.62-donk/Donk-Switch-Portable-4.0.62.exe",
                "release_url": "https://github.com/phancongdong/donk-switch/releases/tag/v4.0.62-donk"
            }
        })
        .to_string();
        let (origin, _, handle) = spawn_mock_server(vec![http_json("200 OK", &body)]);
        let info = check_donk_switch_update_at(&format!("{origin}/api/donk-switch/latest"), None, "4.0.61")
            .await
            .expect("update info");
        handle.join().unwrap();
        assert!(info.has_update);
        assert_eq!(info.available_version, "4.0.62");
        assert_eq!(info.tag, "v4.0.62-donk");
    }
}
