//! Review daemon configuration (`~/.config/libre-cr/review.toml`).
//!
//! Layout mirrors `specs/04-review-daemon.md` § Configuration.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::provider::StreamEvent;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Config {
    #[serde(default)]
    pub server: ServerConfig,
    #[serde(default)]
    pub storage: StorageConfig,
    #[serde(default)]
    pub provider: ProviderConfig,
    #[serde(default)]
    pub code_daemon: CodeDaemonConfig,
    #[serde(default)]
    pub mcp_server: McpServerConfig,
    #[serde(default)]
    pub global_instructions: GlobalInstructions,
    #[serde(default)]
    pub limits: Limits,
    /// Mock-mode toggles, only used in tests / Phase 2 verification.
    #[serde(default)]
    pub mock: MockConfig,
}

/// The same on every start, because each paired browser remembers the endpoint
/// and has to be paired again when it changes.
pub const DEFAULT_PORT: u16 = 8765;

#[derive(Debug, Clone, Serialize, Deserialize)]
// Container-level default: a partial section in review.toml (e.g. a [provider]
// block with only `kind`) fills missing fields from Default instead of failing
// to parse. Found by manual testing with a minimal hand-written config.
#[serde(default)]
pub struct ServerConfig {
    pub bind: String,
    pub port: u16,
    pub endpoint_file: String,
    pub token_file: String,
    pub install_key_file: String,
    pub extension_origin: String,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            bind: "127.0.0.1".into(),
            port: DEFAULT_PORT,
            endpoint_file: "~/.config/libre-cr/endpoint".into(),
            token_file: "~/.config/libre-cr/token".into(),
            install_key_file: "~/.config/libre-cr/install_key".into(),
            extension_origin: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
// Container-level default: a partial section in review.toml (e.g. a [provider]
// block with only `kind`) fills missing fields from Default instead of failing
// to parse. Found by manual testing with a minimal hand-written config.
#[serde(default)]
pub struct StorageConfig {
    pub data_dir: String,
    pub db: String,
}

impl Default for StorageConfig {
    fn default() -> Self {
        Self {
            data_dir: "~/.local/share/libre-cr-review".into(),
            db: "~/.local/share/libre-cr-review/state.db".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
// Container-level default: a partial section in review.toml (e.g. a [provider]
// block with only `kind`) fills missing fields from Default instead of failing
// to parse. Found by manual testing with a minimal hand-written config.
#[serde(default)]
pub struct ProviderConfig {
    pub kind: String,
    #[serde(default)]
    pub api_key_enc: String,
    pub model: String,
    pub max_tokens: u32,
    pub temperature: f64,
    #[serde(default)]
    pub endpoint: String,
    /// Where the `chatgpt` kind keeps its OAuth tokens. Configurable so tests
    /// (and a second daemon) never share one sign-in by accident.
    ///
    /// Settable from `review.toml` only — deliberately *not* part of the
    /// `POST /v1/config` patch. `save_tokens` creates or truncates whatever
    /// path this names, so accepting it over HTTP would let a paired caller
    /// choose which file the daemon overwrites.
    #[serde(default = "default_chatgpt_token_file")]
    pub chatgpt_token_file: String,
}

pub fn default_chatgpt_token_file() -> String {
    "~/.config/libre-cr/chatgpt-auth.json".into()
}

impl Default for ProviderConfig {
    fn default() -> Self {
        Self {
            kind: "mock".into(),
            api_key_enc: String::new(),
            model: "mock-model".into(),
            // Same floor as `suggested_max_tokens`: 4,096 can go entirely on
            // a reasoning model's thinking.
            max_tokens: 8192,
            // Not zero. Greedy decoding makes a repeated tool call an
            // absorbing state: identical context in, identical call out, and
            // re-running it produces an identical observation. One question
            // spent 27 identical greps that way. A little randomness breaks
            // the tie without making tool routing erratic.
            temperature: 0.2,
            endpoint: String::new(),
            chatgpt_token_file: default_chatgpt_token_file(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
// Container-level default: a partial section in review.toml (e.g. a [provider]
// block with only `kind`) fills missing fields from Default instead of failing
// to parse. Found by manual testing with a minimal hand-written config.
#[serde(default)]
pub struct CodeDaemonConfig {
    pub mode: String,
    pub binary: String,
    #[serde(default)]
    pub external_socket: String,
    pub restart_on_failure: bool,
    pub max_restarts_per_hour: u32,
}

impl Default for CodeDaemonConfig {
    fn default() -> Self {
        Self {
            mode: "spawn".into(),
            binary: "libre-cr-code".into(),
            external_socket: String::new(),
            restart_on_failure: true,
            max_restarts_per_hour: 5,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
// Container-level default: a partial section in review.toml (e.g. a [provider]
// block with only `kind`) fills missing fields from Default instead of failing
// to parse. Found by manual testing with a minimal hand-written config.
#[serde(default)]
pub struct McpServerConfig {
    pub enabled: bool,
    pub stdio: bool,
    pub sse: bool,
}

impl Default for McpServerConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            stdio: true,
            sse: true,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GlobalInstructions {
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
// Container-level default: a partial section in review.toml (e.g. a [provider]
// block with only `kind`) fills missing fields from Default instead of failing
// to parse. Found by manual testing with a minimal hand-written config.
#[serde(default)]
pub struct Limits {
    pub max_tool_turns: u32,
    pub session_idle_evict_days: u32,
    // The context caps below bound what reaches the model. Every one is
    // editable from the extension's settings page (`POST /v1/config`), because
    // the right value depends on the model's context window: measured on one
    // PR, a single `get_pr_diff` without `paths` returned 589,499 chars
    // (~168k tokens) — over half of a 262k-token window in one tool result.
    /// Max chars of one live tool result handed to the model. Exceeding it
    /// truncates the result and tells the model to narrow its request; the
    /// turn still completes.
    pub max_tool_result_chars: usize,
    /// Max total chars of live tool output for one turn, across every round.
    /// The per-result cap alone still permits `max_tool_turns` × that cap.
    pub max_turn_tool_chars: usize,
    /// Max chars of earlier conversation sent with a new message. The whole
    /// conversation goes along until it reaches this; then the oldest tool
    /// results are shortened first, and only after that are the oldest
    /// exchanges left out.
    pub max_history_chars: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_tool_turns: 25,
            session_idle_evict_days: 90,
            max_tool_result_chars: 20_000,
            max_turn_tool_chars: 120_000,
            max_history_chars: 200_000,
        }
    }
}

/// Mock toggles used for the Phase 2 smoke flow. Not persisted by default —
/// tests and the integration harness set these in memory.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MockConfig {
    /// If true, sessions get a fake worktree path immediately.
    #[serde(default)]
    pub code_intel: bool,
    /// Script the mock provider replays, in order. Each event optionally
    /// delayed by `delay_ms`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub provider_script: Vec<ScriptedEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScriptedEvent {
    #[serde(default)]
    pub delay_ms: u64,
    pub event: StreamEvent,
}

impl Config {
    pub fn load(path: &Path) -> Result<Self> {
        if !path.exists() {
            return Ok(Self::default());
        }
        let s = std::fs::read_to_string(path)?;
        let cfg: Config =
            toml::from_str(&s).map_err(|e| Error::Internal(format!("parse review.toml: {e}")))?;
        Ok(cfg)
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let s = toml::to_string_pretty(self)
            .map_err(|e| Error::Internal(format!("write review.toml: {e}")))?;
        std::fs::write(path, s)?;
        Ok(())
    }

    /// Default config path: `$XDG_CONFIG_HOME/libre-cr/review.toml`, falling
    /// back to `~/.config/libre-cr/review.toml`.
    ///
    /// Deliberately NOT `dirs::config_dir()`: on macOS that resolves to
    /// `~/Library/Application Support`, which silently diverges from where the
    /// wrapper CLI, the docs, and this daemon's own token/endpoint files live
    /// (`~/.config/libre-cr/`). Found by manual testing — the daemon was
    /// ignoring the `review.toml` the user (and `libre-cr` wrapper) wrote.
    pub fn default_path() -> PathBuf {
        let base = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| libre_cr_common::home::home_dir().map(|h| h.join(".config")))
            .unwrap_or_else(|| PathBuf::from("."));
        base.join("libre-cr").join("review.toml")
    }

    /// Pre-fix location on macOS (`~/Library/Application Support/libre-cr/`).
    /// Kept only so `load_default()` can migrate an existing file once.
    pub fn macos_legacy_path() -> PathBuf {
        let base = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
        base.join("libre-cr").join("review.toml")
    }

    /// One-time migration: if the new default path has no file but the old
    /// `dirs::config_dir()` location (macOS: Application Support) has one,
    /// copy it over. No-op on platforms where the two coincide (Linux).
    /// Returns the path to load: the new default, or the legacy file in place
    /// when the copy failed — never silently defaults over a readable config.
    pub fn migrate_macos_legacy() -> PathBuf {
        let new_path = Self::default_path();
        let legacy = Self::macos_legacy_path();
        if legacy == new_path || new_path.exists() || !legacy.exists() {
            return new_path;
        }
        if let Some(parent) = new_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        match std::fs::copy(&legacy, &new_path) {
            Ok(_) => {
                tracing::info!(
                    from = %legacy.display(),
                    to = %new_path.display(),
                    "migrated review.toml to ~/.config/libre-cr/"
                );
                new_path
            }
            Err(e) => {
                tracing::warn!(
                    from = %legacy.display(),
                    "could not migrate legacy review.toml: {e}; loading it in place"
                );
                legacy
            }
        }
    }
}

/// Expand `~/` and environment variables in a path string.
/// Caps that suit a context window of `context_tokens`.
///
/// Provider-agnostic on purpose: *what* a model's window is comes from the
/// provider (`Provider::list_models` → `ModelInfo::context_tokens`), and how
/// that window is divided into caps is one policy, here, shared by all of
/// them.
///
/// The caps are in characters and a window is in tokens, so the conversion is
/// explicit rather than buried: ~3.5 chars per token for source code, which is
/// denser than prose. The fractions are the ones the hand-tuned defaults
/// already imply at a 262k window, so deriving on an existing setup reproduces
/// roughly what is configured today instead of quietly re-tuning it.
pub fn derive_limits(
    context_tokens: u64,
    max_output_tokens: Option<u64>,
) -> libre_cr_common::http_api::DerivedLimits {
    const CHARS_PER_TOKEN: f32 = 3.5;
    let chars = context_tokens as f64 * CHARS_PER_TOKEN as f64;
    let part = |fraction: f64, floor: usize| ((chars * fraction) as usize).max(floor);
    libre_cr_common::http_api::DerivedLimits {
        context_tokens,
        chars_per_token: CHARS_PER_TOKEN,
        max_tokens: suggested_max_tokens(context_tokens, max_output_tokens),
        // Floors keep a tiny window from producing caps the agent loop cannot
        // make progress under (`TOOL_RESULT_FLOOR_CHARS` is 2,000).
        max_tool_result_chars: part(0.020, 4_000),
        max_turn_tool_chars: part(0.130, 20_000),
        max_history_chars: part(0.220, 20_000),
    }
}

/// Suggested `provider.max_tokens`: headroom for one long answer, bounded by
/// the window it has to share and by whatever the model will actually emit.
///
/// A fraction of the context, because on Anthropic — and most
/// OpenAI-compatible providers — `input + max_tokens` must fit the window, so
/// a large reservation starves the conversation of input room. Floored at
/// 8,192, because reasoning models spend thinking tokens against this and
/// 4,096 can go entirely on thinking, truncating the answer before it writes a
/// visible word. Ceilinged, because past a point more headroom buys nothing:
/// an answer to a review question is not 200k tokens long.
pub fn suggested_max_tokens(context_tokens: u64, max_output_tokens: Option<u64>) -> u32 {
    const FRACTION: f64 = 0.08;
    const FLOOR: u64 = 8_192;
    const CEILING: u64 = 32_768;
    let want = ((context_tokens as f64 * FRACTION) as u64).clamp(FLOOR, CEILING);
    // The floor must not outgrow the window it shares: on a toy context, half
    // is already generous.
    let want = want.min((context_tokens / 2).max(1));
    // The model's own ceiling wins over every heuristic, including the floor:
    // asking for more than it will emit is an error, not a preference.
    let bounded = match max_output_tokens {
        Some(cap) if cap > 0 => want.min(cap),
        _ => want,
    };
    bounded.max(1) as u32
}

pub fn expand_path(s: &str) -> PathBuf {
    libre_cr_common::home::expand_tilde(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_stable() {
        let c = Config::default();
        assert_eq!(c.server.bind, "127.0.0.1");
        assert_eq!(c.server.port, 8765); // what the extension suggests
        assert_eq!(c.limits.max_tool_turns, 25);
        assert_eq!(c.limits.max_history_chars, 200_000);
        assert_eq!(c.provider.kind, "mock");
    }

    #[test]
    fn round_trip_toml() {
        let c = Config::default();
        let s = toml::to_string(&c).unwrap();
        let back: Config = toml::from_str(&s).unwrap();
        assert_eq!(back.server.bind, c.server.bind);
        assert_eq!(back.limits.max_tool_turns, c.limits.max_tool_turns);
    }

    /// Caps that no longer exist are still in people's config files.
    #[test]
    fn retired_limits_in_a_config_file_are_ignored() {
        let cfg: Config = toml::from_str(
            "[limits]\nmax_tool_turns = 7\nmax_history_messages = 30\nreplay_full_turns = 2\n",
        )
        .expect("an older review.toml must still parse");
        assert_eq!(cfg.limits.max_tool_turns, 7);
        assert_eq!(cfg.limits.max_history_chars, 200_000);
    }

    #[test]
    fn partial_provider_section_parses_with_defaults() {
        // Manual-testing regression: a hand-written minimal config (exactly
        // what docs/manual-testing.md shows) must not fail on missing fields.
        let toml_src = r#"
[provider]
kind = "mock"
model = "mock"

[mock]
code_intel = true

[[mock.provider_script]]
event = { type = "text_delta", text = "hi" }
"#;
        let cfg: Config = toml::from_str(toml_src).expect("partial config must parse");
        assert_eq!(cfg.provider.kind, "mock");
        assert_eq!(cfg.provider.model, "mock");
        assert_eq!(cfg.provider.max_tokens, 8192); // filled from Default
        assert!(cfg.mock.code_intel);
        assert_eq!(cfg.mock.provider_script.len(), 1);
    }

    #[test]
    fn default_path_is_xdg_dot_config_not_application_support() {
        // macOS regression found in manual testing: dirs::config_dir()
        // resolves to `~/Library/Application Support`, so the daemon ignored
        // the review.toml at `~/.config/libre-cr/` that the wrapper, docs,
        // and its own token/endpoint files use.
        let p = Config::default_path();
        let s = p.to_string_lossy();
        assert!(s.ends_with("review.toml"), "unexpected: {s}");
        if std::env::var_os("XDG_CONFIG_HOME").is_none() {
            assert!(
                s.contains(".config"),
                "default_path must live under ~/.config, got: {s}"
            );
            assert!(
                !s.contains("Application Support"),
                "default_path must not use Application Support: {s}"
            );
        }
    }

    #[test]
    fn default_temperature_is_not_greedy() {
        assert!(
            ProviderConfig::default().temperature > 0.0,
            "temperature 0 makes a repeated tool call an absorbing state"
        );
    }

    /// Deriving at the window the current defaults were tuned for must land
    /// near those defaults — otherwise "derive" silently re-tunes a working
    /// setup the first time someone presses it.
    #[test]
    fn suggested_max_tokens_is_headroom_not_a_claim_on_the_window() {
        // A big window does not justify a big reservation: input room is the
        // scarce half, and answers are not 200k tokens long.
        assert_eq!(suggested_max_tokens(1_048_576, None), 32_768);
        assert_eq!(suggested_max_tokens(272_000, None), 21_760);
        assert_eq!(suggested_max_tokens(128_000, None), 10_240);
        // Floored: a reasoning model can spend 4,096 on thinking alone, so
        // the floor leaves room to think *and* answer.
        assert_eq!(suggested_max_tokens(128_000, None), 10_240);
        assert_eq!(suggested_max_tokens(64_000, None), 8_192);
        // …but never more than half a small window.
        assert_eq!(suggested_max_tokens(16_000, None), 8_000);
        // The model's stated ceiling beats the heuristic in both directions.
        assert_eq!(suggested_max_tokens(1_048_576, Some(943_718)), 32_768);
        assert_eq!(suggested_max_tokens(1_048_576, Some(8_192)), 8_192);
        assert_eq!(suggested_max_tokens(16_000, Some(2_048)), 2_048);
        // Whatever happens, it fits the window it shares.
        for ctx in [8_000u64, 128_000, 272_000, 1_048_576] {
            assert!((suggested_max_tokens(ctx, None) as u64) < ctx);
        }
    }

    #[test]
    fn derived_caps_match_the_hand_tuned_defaults_at_262k() {
        let d = derive_limits(262_144, None);
        let l = Limits::default();
        let near = |got: usize, want: usize| {
            let diff = got.abs_diff(want) as f64 / want as f64;
            assert!(diff < 0.10, "derived {got} is not within 10% of {want}");
        };
        near(d.max_tool_result_chars, l.max_tool_result_chars);
        near(d.max_turn_tool_chars, l.max_turn_tool_chars);
        near(d.max_history_chars, l.max_history_chars);
    }

    #[test]
    fn derived_caps_scale_with_the_window_and_have_floors() {
        let small = derive_limits(128_000, None);
        let big = derive_limits(872_000, None);
        assert!(small.max_turn_tool_chars < big.max_turn_tool_chars);
        // A toy window still leaves the loop room to make progress.
        let tiny = derive_limits(4_000, None);
        assert_eq!(tiny.max_tool_result_chars, 4_000);
        assert_eq!(tiny.max_turn_tool_chars, 20_000);
    }

    #[test]
    fn expand_tilde() {
        let p = expand_path("~/foo");
        assert!(!p.to_string_lossy().starts_with('~'));
    }

    #[test]
    fn save_and_load_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("review.toml");
        let mut c = Config::default();
        c.server.port = 1234;
        c.save(&p).unwrap();
        let back = Config::load(&p).unwrap();
        assert_eq!(back.server.port, 1234);
    }
}
