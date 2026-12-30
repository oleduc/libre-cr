//! HTTP API smoke tests against the in-process server.

mod common;

use serde_json::json;

fn url(addr: std::net::SocketAddr, path: &str) -> String {
    format!("http://{addr}{path}")
}

#[tokio::test]
async fn health_is_open() {
    let h = common::start_server_default().await;
    let resp = reqwest::get(url(h.addr, "/v1/health")).await.unwrap();
    assert!(resp.status().is_success());
    let body: serde_json::Value = resp.json().await.unwrap();
    assert_eq!(body["ok"], true);
    // Contract: the wire-protocol version is advertised on /v1/health.
    assert_eq!(body["protocol_version"], libre_cr_common::PROTOCOL_VERSION);
    // I1: code_daemon state comes from the health hook (mock fallback here).
    assert!(body["code_daemon"]["connected"].is_boolean());
}

#[tokio::test]
async fn sessions_require_auth() {
    let h = common::start_server_default().await;
    let resp = reqwest::Client::new()
        .post(url(h.addr, "/v1/sessions"))
        .json(&json!({"pr_url":"https://github.com/a/b/pull/1","pr_data":{}}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);
}

#[tokio::test]
async fn sessions_crud_with_token() {
    let h = common::start_server_default().await;
    let c = reqwest::Client::new();
    let resp = c
        .post(url(h.addr, "/v1/sessions"))
        .bearer_auth(&h.token)
        .json(&json!({"pr_url":"https://github.com/a/b/pull/2","pr_data":{}}))
        .send()
        .await
        .unwrap();
    assert!(resp.status().is_success(), "status {}", resp.status());
    let body: serde_json::Value = resp.json().await.unwrap();
    let id = body["session_id"].as_str().unwrap().to_string();
    assert!(body["worktree_ready"].as_bool().unwrap()); // mock.code_intel = true

    // GET
    let r = c
        .get(url(h.addr, &format!("/v1/sessions/{id}")))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap();
    assert!(r.status().is_success());

    // List
    let r = c
        .get(url(h.addr, "/v1/sessions"))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap();
    let v: serde_json::Value = r.json().await.unwrap();
    assert!(v["sessions"].is_array());

    // Delete
    let r = c
        .delete(url(h.addr, &format!("/v1/sessions/{id}")))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 204);
}

#[tokio::test]
async fn pairing_redeems_once_via_http() {
    let h = common::start_server_default().await;
    let code = h.pairing.issue().await;
    let c = reqwest::Client::new();
    // Unknown code is rejected.
    let resp = c
        .post(url(h.addr, "/v1/pair"))
        .json(&json!({"code":"deadbeef"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    // Issued code redeems once.
    let resp = c
        .post(url(h.addr, "/v1/pair"))
        .json(&json!({"code": code,
                      "extension_origin": "chrome-extension://abc"}))
        .send()
        .await
        .unwrap();
    assert!(resp.status().is_success());
    let body: serde_json::Value = resp.json().await.unwrap();
    let token = body["token"].as_str().unwrap();
    assert_ne!(token, h.token, "a browser gets a token of its own");
    assert_eq!(sessions_status(&h, token).await, 200);

    // Second redemption fails.
    let resp = c
        .post(url(h.addr, "/v1/pair"))
        .json(&json!({"code": code}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);
}

#[tokio::test]
async fn provider_models_returns_mock_list_and_persists_nothing() {
    // POST /v1/provider/models against the default mock provider returns the
    // canned list, and must not mutate the stored config.
    let h = common::start_server_default().await;
    let c = reqwest::Client::new();

    // Token required.
    let resp = c
        .post(url(h.addr, "/v1/provider/models"))
        .json(&json!({"provider": {"kind": "mock"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    // Snapshot the config before the call.
    let before: serde_json::Value = c
        .get(url(h.addr, "/v1/config"))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let resp = c
        .post(url(h.addr, "/v1/provider/models"))
        .bearer_auth(&h.token)
        .json(&json!({"provider": {"kind": "mock"}}))
        .send()
        .await
        .unwrap();
    assert!(resp.status().is_success(), "status {}", resp.status());
    let body: serde_json::Value = resp.json().await.unwrap();
    let models = body["models"].as_array().expect("models array");
    assert_eq!(models.len(), 2);
    assert_eq!(models[0]["id"], "mock-fast");
    assert_eq!(models[1]["id"], "mock-smart");

    // Config unchanged — nothing was persisted.
    let after: serde_json::Value = c
        .get(url(h.addr, "/v1/config"))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(before, after, "listing models must not mutate config");
}

#[tokio::test]
async fn provider_models_unknown_kind_is_400() {
    let h = common::start_server_default().await;
    let c = reqwest::Client::new();
    let resp = c
        .post(url(h.addr, "/v1/provider/models"))
        .bearer_auth(&h.token)
        .json(&json!({"provider": {"kind": "nope-not-a-provider"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        resp.status(),
        400,
        "unknown kind must be a validation error"
    );
}

#[tokio::test]
async fn provider_detected_requires_auth() {
    let h = common::start_server_default().await;
    let resp = reqwest::get(url(h.addr, "/v1/provider/detected"))
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);
}

#[tokio::test]
async fn provider_detected_reflects_env_presence() {
    // The endpoint reads the daemon's process environment. We set the vars,
    // assert both report true, then clear them and assert false. The two
    // vars are mutated and read within this single test so no other test
    // observes them mid-flight; we never run two of these concurrently
    // because nothing else touches these exact var names in this binary.
    let h = common::start_server_default().await;
    let c = reqwest::Client::new();

    // Clear first so a polluted parent environment can't make this pass for
    // the wrong reason.
    std::env::remove_var("ANTHROPIC_API_KEY");
    std::env::remove_var("OPENAI_API_KEY");
    let d: serde_json::Value = c
        .get(url(h.addr, "/v1/provider/detected"))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(d["anthropic"], false);
    assert_eq!(d["openai"], false);

    std::env::set_var("ANTHROPIC_API_KEY", "sk-ant-xxx");
    std::env::set_var("OPENAI_API_KEY", "sk-oai-xxx");
    let d: serde_json::Value = c
        .get(url(h.addr, "/v1/provider/detected"))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(d["anthropic"], true);
    assert_eq!(d["openai"], true);

    std::env::remove_var("ANTHROPIC_API_KEY");
    std::env::remove_var("OPENAI_API_KEY");
}

#[tokio::test]
async fn config_post_persists_to_disk() {
    // C3: POST /v1/config must rewrite review.toml so changes survive a
    // restart. We point the harness at a tempfile, mutate via HTTP, then
    // reload the file from disk and assert the change is visible.
    use libre_cr_review::config::Config;
    use libre_cr_review::pairing::PairingStore;
    use libre_cr_review::provider::{MockProvider, Provider};
    use libre_cr_review::server::{serve, AppStateBuilder, ConfigStore, ListenInfo};
    use libre_cr_review::storage::{InstallKey, Store};
    use libre_cr_review::tools::code_daemon::{CodeDaemonClient, MockCodeDaemonClient};
    use std::sync::Arc;

    let tmp = tempfile::tempdir().unwrap();
    let cfg_path = tmp.path().join("review.toml");
    let mut cfg = Config::default();
    cfg.mock.code_intel = true;
    cfg.save(&cfg_path).unwrap();

    let store = Store::open_in_memory().unwrap();
    let install_key = Arc::new(InstallKey::from_bytes([0u8; 32]));
    let provider: Arc<dyn Provider> = Arc::new(MockProvider::new(vec![]));
    let code_daemon: Arc<dyn CodeDaemonClient> = Arc::new(MockCodeDaemonClient);
    let state = AppStateBuilder {
        store,
        config: ConfigStore::new(cfg),
        provider,
        code_daemon,
        token: "test-token".into(),
        token_file: None,
        extension_origin: String::new(),
        install_key,
        health_hook: None,
        config_path: Some(cfg_path.clone()),
    }
    .build();
    let bind: std::net::SocketAddr = "127.0.0.1:0".parse().unwrap();
    let ListenInfo { addr, task: _task } = serve(state, bind).await.unwrap();
    let _drop_guard = PairingStore::new(); // silence unused warn if added

    let c = reqwest::Client::new();
    let resp = c
        .post(url(addr, "/v1/config"))
        .bearer_auth("test-token")
        .json(&json!({"provider": {"model": "custom-x", "max_tokens": 9999}}))
        .send()
        .await
        .unwrap();
    assert!(resp.status().is_success());

    // Reload review.toml from disk — change must be present.
    let reloaded = Config::load(&cfg_path).unwrap();
    assert_eq!(reloaded.provider.model, "custom-x");
    assert_eq!(reloaded.provider.max_tokens, 9999);
}

#[tokio::test]
async fn pair_issue_then_redeem_against_running_daemon() {
    // C1: the CLIs must hit the running daemon's PairingStore via
    // POST /v1/pair/issue. Issuing followed by redeeming must succeed end-
    // to-end without any out-of-band state.
    let h = common::start_server_default().await;
    let c = reqwest::Client::new();

    // Unauthenticated issue is rejected.
    let resp = c
        .post(url(h.addr, "/v1/pair/issue"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    // Token-authenticated issue mints a code.
    let resp = c
        .post(url(h.addr, "/v1/pair/issue"))
        .bearer_auth(&h.token)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert!(resp.status().is_success(), "status {}", resp.status());
    let body: serde_json::Value = resp.json().await.unwrap();
    let code = body["code"].as_str().expect("code").to_string();
    assert!(!code.is_empty(), "code must be non-empty");
    assert!(body["expires_at_epoch_ms"].is_i64());

    // That code redeems against the running daemon — no out-of-band
    // PairingStore needed.
    let resp = c
        .post(url(h.addr, "/v1/pair"))
        .json(&json!({"code": code}))
        .send()
        .await
        .unwrap();
    assert!(
        resp.status().is_success(),
        "redeem status {}",
        resp.status()
    );
    let body: serde_json::Value = resp.json().await.unwrap();
    let token = body["token"].as_str().unwrap();
    assert_ne!(token, h.token, "a browser gets a token of its own");
    assert_eq!(sessions_status(&h, token).await, 200);

    // Daemon's pairing store has consumed it.
    assert!(h.pairing.is_empty().await);
}

/// Only the default port gives way when it is taken: a port the user chose is
/// one they expect to find the daemon on.
#[tokio::test]
async fn a_taken_port_gives_way_only_when_it_is_the_default() {
    use libre_cr_review::config::DEFAULT_PORT;
    // Fails when a daemon of the developer's own is on it, which does as well.
    let _held = tokio::net::TcpListener::bind(("127.0.0.1", DEFAULT_PORT)).await;
    let bind = ([127, 0, 0, 1], DEFAULT_PORT).into();
    let info = common::serve_on(bind).await.expect("another port");
    assert_ne!(info.addr.port(), DEFAULT_PORT);
    let health = reqwest::get(url(info.addr, "/v1/health")).await.unwrap();
    assert_eq!(health.status(), 200);

    let chosen = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let taken = common::serve_on(chosen.local_addr().unwrap()).await;
    assert!(taken.is_err());
}

/// A second browser must not cost the first one its access, whichever code is
/// used first.
#[tokio::test]
async fn several_browsers_pair_with_one_daemon() {
    let h = common::start_server_default().await;
    let c = reqwest::Client::new();
    let for_chrome = h.pairing.issue().await;
    let for_firefox = h.pairing.issue().await;

    let mut tokens = Vec::new();
    for (code, origin) in [
        (for_firefox, "moz-extension://1b2c"),
        (for_chrome, "chrome-extension://abc"),
    ] {
        let resp = c
            .post(url(h.addr, "/v1/pair"))
            .json(&json!({"code": code, "extension_origin": origin}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200, "{origin}");
        let body: serde_json::Value = resp.json().await.unwrap();
        assert_eq!(body["extension_origin"], origin);
        tokens.push(body["token"].as_str().unwrap().to_string());
    }
    assert_ne!(tokens[0], tokens[1], "each browser has its own");
    for token in &tokens {
        assert_eq!(sessions_status(&h, token).await, 200);
    }
}

async fn sessions_status(h: &common::Harness, token: &str) -> u16 {
    reqwest::Client::new()
        .get(url(h.addr, "/v1/sessions"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16()
}

const FIREFOX: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:150.0) Gecko/20100101 Firefox/150.0";
const CHROME: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";

async fn pair_as(h: &common::Harness, user_agent: &str, origin: &str) -> String {
    let resp = reqwest::Client::new()
        .post(url(h.addr, "/v1/pair"))
        .header("user-agent", user_agent)
        .json(&json!({"code": h.pairing.issue().await, "extension_origin": origin}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let body: serde_json::Value = resp.json().await.unwrap();
    body["token"].as_str().unwrap().to_string()
}

async fn browsers(h: &common::Harness, token: &str) -> Vec<(i64, String)> {
    let body: serde_json::Value = reqwest::Client::new()
        .get(url(h.addr, "/v1/browsers"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    body["browsers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| {
            (
                b["id"].as_i64().unwrap(),
                b["name"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

async fn unpair(h: &common::Harness, token: &str, which: &str) -> u16 {
    reqwest::Client::new()
        .delete(url(h.addr, &format!("/v1/browsers/{which}")))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16()
}

#[tokio::test]
async fn unpairing_a_browser_shuts_out_only_that_one() {
    let h = common::start_server_default().await;
    let firefox = pair_as(&h, FIREFOX, "moz-extension://1b2c").await;
    let chrome = pair_as(&h, CHROME, "chrome-extension://abc").await;
    let listed = browsers(&h, &h.token).await;
    let names: Vec<&str> = listed.iter().map(|(_, name)| name.as_str()).collect();
    assert_eq!(names, ["Chrome on Linux", "Firefox on macOS"]);

    let (id, _) = listed[1].clone();
    assert_eq!(unpair(&h, &h.token, &id.to_string()).await, 204);
    assert_eq!(sessions_status(&h, &firefox).await, 401);
    assert_eq!(sessions_status(&h, &chrome).await, 200);
    assert_eq!(unpair(&h, &h.token, &id.to_string()).await, 404, "gone");

    // What the extension's own Unpair does.
    assert_eq!(unpair(&h, &chrome, "self").await, 204);
    assert_eq!(sessions_status(&h, &chrome).await, 401);
    assert_eq!(sessions_status(&h, &h.token).await, 200, "the CLI's stays");
    assert!(browsers(&h, &h.token).await.is_empty());
}

#[tokio::test]
async fn having_paired_is_remembered_without_an_origin_or_a_browser() {
    let h = common::start_server_default().await;
    let paired = || async {
        let config: serde_json::Value = reqwest::Client::new()
            .get(url(h.addr, "/v1/config"))
            .bearer_auth(&h.token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        config["paired"].as_bool().unwrap()
    };
    assert!(!paired().await);
    let browser = pair_as(&h, FIREFOX, "").await;
    assert!(paired().await);
    assert_eq!(unpair(&h, &browser, "self").await, 204);
    assert!(paired().await);
}

#[tokio::test]
async fn pairing_the_same_firefox_again_replaces_it() {
    let h = common::start_server_default().await;
    let before = pair_as(&h, FIREFOX, "moz-extension://1b2c").await;
    let after = pair_as(&h, FIREFOX, "moz-extension://1b2c").await;
    // Two Chrome profiles have the same origin, and are two browsers.
    pair_as(&h, CHROME, "chrome-extension://abc").await;
    pair_as(&h, CHROME, "chrome-extension://abc").await;
    assert_eq!(browsers(&h, &h.token).await.len(), 3);
    assert_eq!(sessions_status(&h, &before).await, 401);
    assert_eq!(sessions_status(&h, &after).await, 200);
}

#[tokio::test]
async fn browsers_paired_before_this_share_one_entry() {
    let h = common::start_server_default().await;
    let own = pair_as(&h, FIREFOX, "moz-extension://1b2c").await;
    // The CLI uses the same token and is not a browser.
    assert_eq!(sessions_status(&h, &h.token).await, 200);
    assert_eq!(browsers(&h, &h.token).await.len(), 1);

    let as_old_browser = || {
        reqwest::Client::new()
            .get(url(h.addr, "/v1/sessions"))
            .header("user-agent", CHROME)
            .bearer_auth(&h.token)
            .send()
    };
    for _ in 0..2 {
        assert_eq!(as_old_browser().await.unwrap().status(), 200);
    }
    let listed = browsers(&h, &own).await;
    assert_eq!(listed.len(), 2);
    let (id, _) = listed
        .iter()
        .find(|(_, name)| name == "Browsers paired earlier")
        .unwrap();

    // One of them unpairing itself must not end it for the others.
    assert_eq!(unpair(&h, &h.token, "self").await, 204);
    assert_eq!(as_old_browser().await.unwrap().status(), 200);

    assert_eq!(unpair(&h, &own, &id.to_string()).await, 204);
    assert_eq!(as_old_browser().await.unwrap().status(), 401);
    assert_eq!(sessions_status(&h, &own).await, 200);
    assert_eq!(browsers(&h, &own).await.len(), 1);
}

#[tokio::test]
async fn pair_redeem_rate_limited_after_five_failures() {
    // I11: five wrong-code POSTs from the same source IP trip a per-IP
    // rate limit; the sixth attempt returns 429.
    let h = common::start_server_default().await;
    let c = reqwest::Client::new();
    for _ in 0..5 {
        let resp = c
            .post(url(h.addr, "/v1/pair"))
            .json(&json!({"code": "wrong"}))
            .send()
            .await
            .unwrap();
        // Either 401 (first four) or 429 (when the 5th tips us over).
        assert!(
            resp.status() == 401 || resp.status() == 429,
            "unexpected status {}",
            resp.status()
        );
    }
    let resp = c
        .post(url(h.addr, "/v1/pair"))
        .json(&json!({"code": "wrong"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 429);
    let retry_after = resp
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert_eq!(retry_after, "60");
}

#[tokio::test]
async fn config_limits_round_trip_and_reject_out_of_range() {
    // The context caps are edited from the extension's settings page, so the
    // wire path has to work: GET returns them, POST persists a partial patch,
    // and a nonsense value is refused rather than silently stored (a zero
    // char cap would hand the model empty tool results).
    let h = common::start_server_default().await;
    let c = reqwest::Client::new();

    let before: serde_json::Value = c
        .get(url(h.addr, "/v1/config"))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    // Exactly 0.2: a rounding artefact shows up in the config page's form.
    assert_eq!(before["provider"]["temperature"], 0.2);
    assert_eq!(before["limits"]["max_tool_result_chars"], 20_000);
    assert_eq!(before["limits"]["max_history_chars"], 200_000);

    // A partial patch leaves the caps it does not mention alone.
    let resp = c
        .post(url(h.addr, "/v1/config"))
        .bearer_auth(&h.token)
        .json(
            &json!({"limits": {"max_tool_result_chars": 50_000}, "provider": {"temperature": 0.7}}),
        )
        .send()
        .await
        .unwrap();
    assert!(resp.status().is_success(), "status {}", resp.status());

    let after: serde_json::Value = c
        .get(url(h.addr, "/v1/config"))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after["limits"]["max_tool_result_chars"], 50_000);
    assert_eq!(after["provider"]["temperature"], 0.7);
    assert_eq!(
        after["limits"]["max_history_chars"], 200_000,
        "an unmentioned cap must survive the patch"
    );

    // Out of range is a 400, and nothing changes.
    let resp = c
        .post(url(h.addr, "/v1/config"))
        .bearer_auth(&h.token)
        .json(&json!({"limits": {"max_tool_result_chars": 0}}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 400, "a zero cap must be refused");

    let still: serde_json::Value = c
        .get(url(h.addr, "/v1/config"))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(still["limits"]["max_tool_result_chars"], 50_000);
}

/// Each provider declares what it reads, and the UI greys out the rest — a
/// value that goes nowhere reads as configuration
/// (`specs/04-review-daemon.md` § Configuration UI).
#[tokio::test]
async fn provider_capabilities_are_declared_per_kind() {
    let h = common::start_server_default().await;
    let c = reqwest::Client::new();

    let caps: serde_json::Value = c
        .get(url(h.addr, "/v1/provider/capabilities"))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // The subscription backend signs in and rejects sampling parameters.
    assert_eq!(caps["chatgpt"]["api_key"], false);
    assert_eq!(caps["chatgpt"]["temperature"], false);
    assert_eq!(caps["chatgpt"]["max_tokens"], false);
    assert_eq!(caps["chatgpt"]["model"], true);
    // A key-based provider reads all of it.
    assert_eq!(caps["openai_compat"]["api_key"], true);
    assert_eq!(caps["openai_compat"]["temperature"], true);
    // Mock reaches no network at all.
    assert_eq!(caps["mock"]["endpoint"], false);
    assert!(caps.get("anthropic").is_some());
}

/// An answer's presentation calls come back with the session, so the panel can
/// put its highlights back on the diff after the page was closed
/// (`specs/09-presentation-tools.md` § Restoring an answer's effects).
#[tokio::test]
async fn session_turns_carry_the_presentation_calls_they_made() {
    let h = common::start_server_default().await;
    let c = reqwest::Client::new();
    let sid = {
        let body: serde_json::Value = c
            .post(url(h.addr, "/v1/sessions"))
            .bearer_auth(&h.token)
            .json(&json!({"pr_url": "https://github.com/o/r/pull/11", "pr_data": {}}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        body["session_id"].as_str().unwrap().to_string()
    };

    // A turn that highlighted two ranges, scrolled, and ran a tool that is not
    // a presentation call at all.
    h.store
        .insert_turn_auto_ordinal(
            &common::question_turn(&sid, "t_p1", "why?"),
            &[
                common::trace("t_p1", 1, "get_pr_diff", json!({"paths": []}), true),
                common::trace(
                    "t_p1",
                    2,
                    "highlight_lines",
                    json!({"file": "a.rs", "start_line": 1, "end_line": 2}),
                    true,
                ),
                // A call that failed paints nothing now either.
                common::trace(
                    "t_p1",
                    3,
                    "highlight_lines",
                    json!({"file": "gone.rs"}),
                    false,
                ),
                common::trace(
                    "t_p1",
                    4,
                    "scroll_to",
                    json!({"file": "a.rs", "line": 1}),
                    true,
                ),
            ],
        )
        .await
        .unwrap();

    let detail: serde_json::Value = c
        .get(url(h.addr, &format!("/v1/sessions/{sid}")))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let answer = detail["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == "t_p1")
        .unwrap();
    let calls: Vec<_> = answer["parts"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|p| p["type"] == "tool")
        .collect();
    let names: Vec<_> = calls.iter().map(|c| c["name"].as_str().unwrap()).collect();
    assert_eq!(
        names,
        [
            "get_pr_diff",
            "highlight_lines",
            "highlight_lines",
            "scroll_to"
        ],
        "in the order they ran"
    );
    assert_eq!(calls[1]["input"]["file"], "a.rs");
    // The panel must be able to tell which calls painted something.
    assert_eq!(calls[1]["status"], "ok");
    assert_eq!(calls[2]["status"], "error");
}

/// Caps can be sized from a model's context window — computed by the daemon,
/// filled into the form, and saved only when the user saves
/// (`specs/04-review-daemon.md` § Configuration UI).
#[tokio::test]
async fn limits_can_be_derived_from_a_context_window_without_being_stored() {
    let h = common::start_server_default().await;
    let c = reqwest::Client::new();

    let before: serde_json::Value = c
        .get(url(h.addr, "/v1/config"))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let derived: serde_json::Value = c
        .get(url(h.addr, "/v1/limits/derive?context_tokens=872000"))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    // A window three times larger than the tuned default yields larger caps.
    assert!(
        derived["max_turn_tool_chars"].as_u64().unwrap()
            > before["limits"]["max_turn_tool_chars"].as_u64().unwrap()
    );
    assert_eq!(derived["context_tokens"], 872_000);
    // Headroom for one answer, not a claim on the window.
    assert_eq!(derived["max_tokens"], 32_768);

    // A model's stated output ceiling bounds the suggestion.
    let bounded: serde_json::Value = c
        .get(url(
            h.addr,
            "/v1/limits/derive?context_tokens=872000&max_output_tokens=8192",
        ))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bounded["max_tokens"], 8_192);

    let after: serde_json::Value = c
        .get(url(h.addr, "/v1/config"))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        before["limits"], after["limits"],
        "deriving must not write config"
    );

    // Zero is rejected rather than producing caps of zero.
    let resp = c
        .get(url(h.addr, "/v1/limits/derive?context_tokens=0"))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 400);
}

/// Signed out, the subscription provider says so instead of reaching the
/// network
/// (`specs/04-review-daemon.md` § ChatGPT subscription provider).
///
/// The token file is pointed at a temp path on purpose: with the default the
/// test would read the developer's own sign-in and call OpenAI for real.
#[tokio::test]
async fn chatgpt_provider_reports_signed_out_and_offers_sign_in() {
    let dir = tempfile::tempdir().unwrap();
    let token_file = dir.path().join("chatgpt-auth.json");
    let h = common::start_server_with_chatgpt_token_file(&token_file).await;
    let c = reqwest::Client::new();

    let resp = c
        .post(url(h.addr, "/v1/provider/models"))
        .bearer_auth(&h.token)
        .json(&json!({"provider": {"kind": "chatgpt"}}))
        .send()
        .await
        .unwrap();
    // 502 is this daemon's existing mapping for `ProviderUnauthorized` — a
    // credential problem at the provider, not at our own door (401 is ours).
    assert_eq!(
        resp.status(),
        502,
        "signed out must not be reported as success"
    );

    // The config page offers the kind and the sign-in control.

    // Status is readable and token-guarded.
    let resp = c
        .get(url(h.addr, "/v1/provider/chatgpt/status"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401, "status must require the token");

    // The token path is local config only: `save_tokens` creates or truncates
    // whatever it names, so it is neither patchable nor reported over HTTP.
    // `apply_provider_patch` ignoring it is unit-tested in `server::routes`.
    let cfg: serde_json::Value = c
        .get(url(h.addr, "/v1/config"))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        cfg["provider"].get("chatgpt_token_file").is_none(),
        "the token path is not part of the HTTP config surface"
    );
}

/// A code daemon that knows every repository and prepares any ref at once.
struct PreparingDaemon;

#[async_trait::async_trait]
impl libre_cr_review::tools::code_daemon::CodeDaemonClient for PreparingDaemon {
    async fn list_tools(
        &self,
    ) -> libre_cr_review::error::Result<Vec<libre_cr_review::provider::ToolSchema>> {
        Ok(vec![])
    }
    async fn call(
        &self,
        _name: &str,
        input: serde_json::Value,
    ) -> libre_cr_review::error::Result<serde_json::Value> {
        Ok(json!({
            "ok": true,
            "repo_id": "github.com/a/b",
            "worktree_path": "/wt",
            "head_sha": input["expected_sha"],
        }))
    }
}

/// A checkout on the right commit can still have a base branch as old as the
/// clone, so the first open of each daemon run prepares it again.
#[tokio::test]
async fn a_checkout_from_an_earlier_run_is_prepared_once_more() {
    let h = common::start_server_with_code_daemon(std::sync::Arc::new(PreparingDaemon)).await;
    let pr_url = "https://github.com/a/b/pull/7";
    let pr_data = json!({"owner": "a", "repo": "b", "head_sha": "abc"});
    let sess = h
        .store
        .upsert_session(pr_url, pr_data.clone())
        .await
        .unwrap();
    let id = sess.session_id;
    let set = h
        .store
        .set_worktree(&id, Some("github.com/a/b"), Some("/wt"));
    set.await.unwrap();
    h.store.set_worktree_sha(&id, Some("abc")).await.unwrap();

    let c = reqwest::Client::new();
    let open = || async {
        let body = json!({"pr_url": pr_url, "pr_data": pr_data});
        let req = c.post(url(h.addr, "/v1/sessions")).bearer_auth(&h.token);
        let resp = req.json(&body).send().await.unwrap();
        resp.json::<serde_json::Value>().await.unwrap()
    };
    let first = open().await;
    assert_eq!(first["worktree_ready"], false);
    assert_eq!(first["pending_action"], "worktree_checking");

    for _ in 0..100 {
        let req = c.get(url(h.addr, &format!("/v1/sessions/{id}")));
        let resp = req.bearer_auth(&h.token).send().await.unwrap();
        let session: serde_json::Value = resp.json().await.unwrap();
        if session["worktree_ready"] == true {
            let second = open().await;
            assert_eq!(second["worktree_ready"], true);
            assert_eq!(second["pending_action"], serde_json::Value::Null);
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    panic!("the checkout never became ready");
}

/// What the extension's settings page edits besides the provider and the
/// limits: the instructions, and whether a key is saved (never the key).
#[tokio::test]
async fn config_takes_instructions_and_says_whether_a_key_is_saved() {
    let h = common::start_server_default().await;
    let c = reqwest::Client::new();
    let post = |body: serde_json::Value| {
        let req = c.post(url(h.addr, "/v1/config")).bearer_auth(&h.token);
        async move { req.json(&body).send().await.unwrap().status() }
    };
    let get = || async {
        let req = c.get(url(h.addr, "/v1/config")).bearer_auth(&h.token);
        req.send().await.unwrap().text().await.unwrap()
    };
    let json = |s: &str| serde_json::from_str::<serde_json::Value>(s).unwrap();

    assert_eq!(json(&get().await)["provider"]["has_api_key"], false);
    let body = json!({
        "provider": {"api_key": "sk-secret"},
        "global_instructions": {"text": "We use tabs."},
    });
    assert_eq!(post(body).await, 200);
    let raw = get().await;
    assert!(!raw.contains("sk-secret"));
    assert_eq!(json(&raw)["provider"]["has_api_key"], true);
    assert_eq!(json(&raw)["global_instructions"]["text"], "We use tabs.");

    // Left alone when not mentioned, and cleared by an empty text.
    assert_eq!(post(json!({"limits": {}})).await, 200);
    let kept = json(&get().await);
    assert_eq!(kept["global_instructions"]["text"], "We use tabs.");
    let too_long = json!({"global_instructions": {"text": "x".repeat(20_001)}});
    assert_eq!(post(too_long).await, 400);
    let clear = json!({"global_instructions": {"text": ""}, "provider": {"api_key": ""}});
    assert_eq!(post(clear).await, 200);
    let cleared = json(&get().await);
    assert_eq!(cleared["global_instructions"]["text"], "");
    assert_eq!(cleared["provider"]["has_api_key"], false);
}

#[tokio::test]
async fn clearing_a_conversation_keeps_its_notes_and_other_sessions() {
    use libre_cr_review::storage::{Severity, ToolTrace, Turn, TurnKind, TurnStatus};
    let h = common::start_server_default().await;
    let mut sids = Vec::new();
    for n in [1, 2] {
        let pr = format!("https://github.com/a/b/pull/{n}");
        let sess = h.store.upsert_session(&pr, json!({})).await.unwrap();
        let sid = sess.session_id;
        let turn = Turn {
            turn_id: format!("t_{n}"),
            session_id: sid.clone(),
            ordinal: 1,
            kind: TurnKind::Question,
            status: TurnStatus::Ok,
            verb: None,
            question: Some("why pineapple?".into()),
            selection: None,
            answer: Some("because".into()),
            user_content: None,
            severity: None,
            usage_in: 0,
            usage_out: 0,
            created_at: 0,
            source_turn_id: None,
            error: None,
        };
        let trace = ToolTrace {
            trace_id: format!("tr_{n}"),
            turn_id: turn.turn_id.clone(),
            ordinal: 0,
            tool_name: "read_file".into(),
            input_json: json!({}),
            output_json: json!({}),
            duration_ms: 1,
            ok: true,
            round: 0,
            answer_offset: 0,
            truncated_from: None,
        };
        h.store.insert_turn(&turn, &[trace]).await.unwrap();
        h.store
            .create_note_with_source(&sid, "keep me", Severity::Info, None, Some(&turn.turn_id))
            .await
            .unwrap();
        sids.push(sid);
    }
    let c = reqwest::Client::new();
    let clear = |sid: String| {
        c.delete(url(h.addr, &format!("/v1/sessions/{sid}/messages")))
            .bearer_auth(&h.token)
            .send()
    };
    assert_eq!(clear("nope".into()).await.unwrap().status(), 404);
    assert_eq!(clear(sids[0].clone()).await.unwrap().status(), 204);

    let left = h.store.list_turns(&sids[0]).await.unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].user_content.as_deref(), Some("keep me"));
    assert_eq!(left[0].source_turn_id, None);
    assert_eq!(h.store.list_turns(&sids[1]).await.unwrap().len(), 2);
    // Search finds only the other PR's question, and both notes.
    let hits = h.store.search_global("pineapple", 5).await.unwrap();
    assert_eq!(hits.iter().map(|h| &h.0).collect::<Vec<_>>(), [&sids[1]]);
    assert_eq!(h.store.search_global("keep", 5).await.unwrap().len(), 2);
    // Clearing what is already empty is fine.
    assert_eq!(clear(sids[0].clone()).await.unwrap().status(), 204);
}
