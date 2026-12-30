//! The setup guide: what is left to do between starting the daemon and the
//! first conversation. It follows what the daemon sees, so steps tick
//! themselves off.

use std::path::{Path, PathBuf};

use chrono::Utc;
use ratatui::style::Stylize;
use ratatui::text::{Line, Span};

use super::log::wrap;
use super::status::{Setup, Snapshot};
use crate::commands::pair::PairingCode;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Step {
    Load,
    Pair,
    Model,
    PullRequest,
    Done,
}

pub struct Guide {
    /// The one step nothing can see: only the user can say it's done.
    loaded: bool,
    code: Option<PairingCode>,
    /// The daemon that issued the code. Another one doesn't know it.
    issued_by: Option<u32>,
    /// The extension in the checkout this program was built from.
    extension: Option<PathBuf>,
    /// Rows hidden above the screen, in a terminal too small for a step.
    scrolled: usize,
    /// How far it can scroll, and the step that was drawn last.
    hidden: usize,
    drawn: Option<Step>,
}

impl Guide {
    pub fn new(extension: Option<PathBuf>) -> Self {
        Self {
            loaded: false,
            code: None,
            issued_by: None,
            extension,
            scrolled: 0,
            hidden: 0,
            drawn: None,
        }
    }

    /// Scroll by rows, down when positive.
    pub fn scroll(&mut self, rows: isize) {
        self.scrolled = self.scrolled.saturating_add_signed(rows).min(self.hidden);
    }

    /// Whether some of it is out of sight.
    pub fn scrolls(&self) -> bool {
        self.hidden > 0
    }

    pub fn step(&self, setup: &Setup) -> Step {
        match setup {
            Setup { paired: false, .. } if !self.loaded => Step::Load,
            Setup { paired: false, .. } => Step::Pair,
            Setup { model: None, .. } => Step::Model,
            Setup {
                opened_pr: false, ..
            } => Step::PullRequest,
            _ => Step::Done,
        }
    }

    pub fn set_loaded(&mut self, loaded: bool) {
        self.loaded = loaded;
    }

    /// Whether it's time to ask the daemon for a code.
    pub fn needs_code(&self, snapshot: &Snapshot) -> bool {
        let Some(setup) = &snapshot.setup else {
            return false;
        };
        let good = self.code.as_ref().is_some_and(|code| {
            // Leaves enough time to type it in.
            code.expires_at_epoch_ms - Utc::now().timestamp_millis() > 60_000
        });
        self.step(setup) == Step::Pair && !(good && self.issued_by == snapshot.review)
    }

    pub fn set_code(&mut self, code: PairingCode, issued_by: Option<u32>) {
        self.code = Some(code);
        self.issued_by = issued_by;
    }

    /// The guide in an area of this size. When there's no room for all of it,
    /// only the current step, which scrolls if that is still too much.
    pub fn rows(&mut self, snapshot: &Snapshot, width: u16, height: u16) -> Vec<Line<'static>> {
        let step = snapshot.setup.as_ref().map(|setup| self.step(setup));
        if self.drawn != step {
            self.drawn = step;
            self.scrolled = 0;
        }
        let height = usize::from(height);
        let mut shown = self.fitting(snapshot, width, height);
        self.hidden = shown.len().saturating_sub(height);
        self.scrolled = self.scrolled.min(self.hidden);
        shown.drain(..self.scrolled);
        shown.truncate(height);
        shown
    }

    fn fitting(&self, snapshot: &Snapshot, width: u16, height: usize) -> Vec<Line<'static>> {
        let rows = |compact| -> Vec<_> {
            let lines = self.lines(snapshot, compact);
            lines
                .into_iter()
                .flat_map(|l| wrap_indented(l, width))
                .collect()
        };
        let all = rows(false);
        if all.len() <= height {
            return all;
        }
        rows(true)
    }

    fn lines(&self, snapshot: &Snapshot, compact: bool) -> Vec<Line<'static>> {
        let Some(setup) = &snapshot.setup else {
            return vec![Line::from("Waiting for the daemon…".dark_gray())];
        };
        let now = self.step(setup);
        let mut lines = vec![
            Line::from(match now {
                Step::Done => "Everything is set up.".green().bold(),
                _ => "Welcome to Libre CR. Four steps to your first review:".bold(),
            }),
            Line::default(),
        ];
        let model = match &setup.model {
            Some(model) => format!("Choose a model ({model})"),
            None => "Choose a model".into(),
        };
        let steps = [
            (Step::Load, "Load the extension in your browser".to_string()),
            (Step::Pair, "Pair it with this daemon".into()),
            (Step::Model, model),
            (Step::PullRequest, "Open a pull request".into()),
        ];
        if compact && now != Step::Done {
            lines.clear();
        }
        for (number, (step, title)) in (1..).zip(steps) {
            if compact && step != now && now != Step::Done {
                continue;
            }
            // Later steps can be done already, on a second visit.
            let done = match step {
                Step::Load => setup.paired || self.loaded,
                Step::Pair => setup.paired,
                Step::Model => setup.model.is_some(),
                _ => setup.opened_pr,
            };
            if step == now {
                lines.push(Line::from(vec![
                    format!("▸ {number}  ").cyan().bold(),
                    title.bold(),
                ]));
                lines.push(Line::default());
                lines.extend(self.details(step).into_iter().map(|mut line| {
                    if line.width() > 0 {
                        line.spans.insert(0, Span::raw("     "));
                    }
                    line
                }));
                lines.push(Line::default());
            } else if done {
                lines.push(Line::from(vec![
                    format!("✓ {number}  ").green(),
                    title.into(),
                ]));
            } else {
                lines.push(Line::from(format!("  {number}  {title}").dark_gray()));
            }
        }
        if now == Step::Done {
            lines.push(Line::default());
            lines.push(Line::from(vec![
                "To use another browser too, load the extension there and type ".into(),
                "pair".cyan(),
                ".".into(),
            ]));
        }
        if compact {
            lines.retain(|line| line.width() > 0);
        }
        lines
    }

    fn details(&self, step: Step) -> Vec<Line<'static>> {
        match step {
            Step::Load => self.how_to_load(),
            Step::Pair => {
                let (endpoint, code) = match &self.code {
                    Some(c) => (c.endpoint.clone(), c.code.clone()),
                    None => ("…".into(), "…".into()),
                };
                vec![
                    Line::from(
                        "Click the Libre CR icon in the browser's toolbar, then Set up, and enter:",
                    ),
                    Line::default(),
                    Line::from(vec!["  Endpoint      ".dark_gray(), endpoint.cyan()]),
                    Line::from(vec!["  Pairing code  ".dark_gray(), code.cyan().bold()]),
                    Line::default(),
                    Line::from(
                        "The code works once. This moves on when the browser is paired."
                            .dark_gray(),
                    ),
                    Line::from("← shows how to load the extension again.".dark_gray()),
                ]
            }
            Step::Model => vec![
                Line::from(
                    "In the extension's settings, under Model: pick a provider, enter its key or",
                ),
                Line::from("sign in, pick a model from the list, and save."),
                Line::default(),
                Line::from("Until then a stand-in answers, with canned text.".dark_gray()),
            ],
            Step::PullRequest => vec![
                Line::from("Open any pull request on GitHub and click the CR button on the page."),
                Line::from("Select some code, or just ask a question."),
            ],
            Step::Done => vec![],
        }
    }

    fn how_to_load(&self) -> Vec<Line<'static>> {
        let dir = self.extension.as_deref();
        let output = dir.unwrap_or(Path::new("extension")).join(".output");
        let chrome = output.join("chrome-mv3");
        let firefox = output.join("firefox-mv2").join("manifest.json");
        let path = |p: &Path| Line::from(vec!["  ".into(), p.display().to_string().cyan()]);
        let mut lines = Vec::new();
        let (what, build) = match (chrome.is_dir(), firefox.is_file()) {
            (true, true) => ("", ""),
            (true, false) => ("For Firefox, build it first", "pnpm build:firefox"),
            (false, true) => ("For Chrome, build it first", "pnpm build"),
            (false, false) => ("Build it first", "pnpm build && pnpm build:firefox"),
        };
        if !build.is_empty() {
            let place = match dir {
                Some(dir) => quoted(&dir.display().to_string()),
                None => "extension".into(),
            };
            lines.extend([
                Line::from(format!("{what}, in another terminal:")),
                Line::from(format!("  cd {place}").cyan()),
                Line::from(format!("  pnpm install && {build}").cyan()),
                Line::default(),
            ]);
        }
        lines.extend([
            Line::from(vec![
                "Chrome   ".bold(),
                "chrome://extensions → Developer mode → Load unpacked →".into(),
            ]),
            path(&chrome),
            Line::from(vec![
                "Firefox  ".bold(),
                "about:debugging#/runtime/this-firefox → Load Temporary Add-on →".into(),
            ]),
            path(&firefox),
            Line::default(),
        ]);
        if cfg!(target_os = "macos") {
            lines.push(Line::from(
                "The folder is hidden: in the file picker, press Cmd+Shift+G and paste the path."
                    .dark_gray(),
            ));
        }
        lines.push(Line::from(vec![
            "Press ".into(),
            "Enter".cyan().bold(),
            " when it's loaded.".into(),
        ]));
        lines
    }
}

/// A path to paste into a shell, in quotes if it needs them.
fn quoted(path: &str) -> String {
    let plain = |c: char| c.is_alphanumeric() || "/\\:._-+@".contains(c);
    if path.chars().all(plain) {
        path.to_string()
    } else if cfg!(windows) {
        format!("\"{path}\"")
    } else {
        format!("'{}'", path.replace('\'', r"'\''"))
    }
}

/// Wrap a line, keeping what wraps as far in as its start.
fn wrap_indented(mut line: Line<'static>, width: u16) -> Vec<Line<'static>> {
    let blank = |span: &Span| span.content.trim().is_empty();
    let indent = line.spans.iter().take_while(|s| blank(s)).count();
    let text = line.spans.split_off(indent);
    wrap(&line.spans, &text, width)
}

/// The `extension` folder of the checkout `program` was built in, if it was.
pub fn find_extension(program: &Path) -> Option<PathBuf> {
    program
        .ancestors()
        .map(|dir| dir.join("extension"))
        .find(|dir| dir.join("wxt.config.ts").is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(paired: bool, model: Option<&str>, opened_pr: bool) -> Snapshot {
        Snapshot {
            review: Some(7),
            setup: Some(Setup {
                paired,
                model: model.map(str::to_string),
                opened_pr,
            }),
            ..Snapshot::default()
        }
    }

    fn text(guide: &Guide, snapshot: &Snapshot) -> String {
        let lines = guide.lines(snapshot, false);
        lines.iter().map(|l| format!("{l}\n")).collect()
    }

    fn code(expires_in_ms: i64) -> PairingCode {
        PairingCode {
            endpoint: "http://127.0.0.1:8765".into(),
            code: "483-291".into(),
            expires_at_epoch_ms: Utc::now().timestamp_millis() + expires_in_ms,
        }
    }

    #[test]
    fn each_step_leads_to_the_next() {
        let mut guide = Guide::new(None);
        let new = snapshot(false, None, false);
        assert!(text(&guide, &new).contains("▸ 1  Load the extension"));
        assert!(!guide.needs_code(&new));

        guide.set_loaded(true);
        assert!(guide.needs_code(&new));
        guide.set_code(code(900_000), Some(7));
        assert!(!guide.needs_code(&new));
        let shown = text(&guide, &new);
        assert!(shown.contains("✓ 1") && shown.contains("▸ 2"), "{shown}");
        assert!(shown.contains("http://127.0.0.1:8765") && shown.contains("483-291"));

        let paired = snapshot(true, None, false);
        assert!(text(&guide, &paired).contains("▸ 3  Choose a model"));
        let model = snapshot(true, Some("claude-opus-5-6"), false);
        let shown = text(&guide, &model);
        assert!(shown.contains("(claude-opus-5-6)") && shown.contains("▸ 4"));
        let done = text(&guide, &snapshot(true, Some("m"), true));
        assert!(done.contains("Everything is set up") && !done.contains('▸'));
    }

    #[test]
    fn a_code_is_replaced_before_it_stops_working() {
        let mut guide = Guide::new(None);
        guide.set_loaded(true);
        let mut now = snapshot(false, None, false);
        guide.set_code(code(30_000), Some(7));
        assert!(guide.needs_code(&now), "about to expire");
        guide.set_code(code(900_000), Some(7));
        now.review = Some(8);
        assert!(guide.needs_code(&now), "the daemon restarted");
    }

    #[test]
    #[cfg(unix)]
    fn the_command_to_build_it_can_be_pasted() {
        for path in ["/home/a/My Projects/libre-cr", "/a/it's $HOME"] {
            let out = std::process::Command::new("sh")
                .args(["-c", &format!("printf %s {}", quoted(path))])
                .output()
                .unwrap();
            assert_eq!(String::from_utf8(out.stdout).unwrap(), path);
        }
        assert_eq!(quoted("/home/a/libre-cr"), "/home/a/libre-cr");
    }

    #[test]
    fn a_build_that_exists_is_not_asked_for() {
        let dir = tempfile::tempdir().unwrap();
        let extension = dir.path().join("extension");
        std::fs::create_dir_all(extension.join(".output/chrome-mv3")).unwrap();
        std::fs::write(extension.join("wxt.config.ts"), "").unwrap();
        let program = dir.path().join("target/release/libre-cr");
        let found = find_extension(&program).unwrap();
        assert_eq!(found, extension);

        let guide = Guide::new(Some(found));
        let new = snapshot(false, None, false);
        assert!(text(&guide, &new).contains("&& pnpm build:firefox\n"));
        assert!(!text(&guide, &new).contains("&& pnpm build "));
        std::fs::create_dir_all(extension.join(".output/firefox-mv2")).unwrap();
        std::fs::write(extension.join(".output/firefox-mv2/manifest.json"), "").unwrap();
        assert!(!text(&guide, &new).contains("pnpm build"));
    }
}
