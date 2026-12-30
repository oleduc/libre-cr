//! The command line of the interactive view: editing, history, completion,
//! and what a typed line means.

use clap::{CommandFactory, Parser};
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

use super::Tab;
use crate::{Cli, Command};

/// What a typed line asks for.
#[derive(Debug, PartialEq, Eq)]
pub enum Typed {
    Nothing,
    Start,
    Stop,
    Restart,
    Show(Tab),
    Clear,
    Help,
    Quit,
    /// Run `libre-cr` with these arguments and show what it prints.
    Run(Vec<String>),
    /// Nothing to run, only this to say.
    Say(String),
}

/// Commands that exist only in the view.
const OWN_COMMANDS: [(&str, &str); 4] = [
    ("setup", "Show the setup guide"),
    ("clear", "Clear the log on screen"),
    ("help", "List the commands"),
    ("quit", "Close this view (Ctrl+C does the same)"),
];

pub fn parse(line: &str) -> Typed {
    let mut words: Vec<String> = line.split_whitespace().map(str::to_string).collect();
    if words.first().is_some_and(|w| w == "libre-cr") {
        words.remove(0);
    }
    match words.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        [] => return Typed::Nothing,
        ["setup"] => return Typed::Show(Tab::Setup),
        ["browsers"] => return Typed::Show(Tab::Browsers),
        ["logs"] => return Typed::Show(Tab::Log),
        ["clear"] => return Typed::Clear,
        ["help"] => return Typed::Help,
        ["quit" | "exit"] => return Typed::Quit,
        _ => {}
    }
    let args = std::iter::once("libre-cr".to_string()).chain(words.iter().cloned());
    match Cli::try_parse_from(args).map(|cli| cli.command) {
        Ok(Command::Start { .. }) => Typed::Start,
        Ok(Command::Stop) => Typed::Stop,
        Ok(Command::Restart) => Typed::Restart,
        // It would never end, and the view follows the log anyway.
        Ok(Command::Logs { follow: true, .. }) => Typed::Show(Tab::Log),
        Ok(Command::Uninstall { .. }) => Typed::Say(
            "Quit first, then run `libre-cr uninstall`: it asks before it removes anything.".into(),
        ),
        Ok(_) => Typed::Run(words),
        // Also how clap answers `help pair` and `pair --help`.
        Err(e) => Typed::Say(e.render().to_string()),
    }
}

/// Every command the view takes, with a description.
pub fn commands() -> Vec<(String, String)> {
    let cli = Cli::command();
    cli.get_subcommands()
        .filter(|c| c.get_name() != "uninstall")
        .map(|c| {
            let about = c.get_about().map(ToString::to_string).unwrap_or_default();
            (c.get_name().to_string(), about)
        })
        .chain(OWN_COMMANDS.map(|(name, about)| (name.to_string(), about.to_string())))
        .collect()
}

#[derive(Default)]
pub struct Input {
    text: Vec<char>,
    cursor: usize,
    history: Vec<String>,
    /// Where in the history the arrow keys are; the end is the new line.
    at: usize,
    /// The new line, kept while looking through the history.
    draft: String,
}

impl Input {
    pub fn text(&self) -> String {
        self.text.iter().collect()
    }

    pub fn before_cursor(&self) -> String {
        self.text[..self.cursor].iter().collect()
    }

    fn set(&mut self, text: &str) {
        self.text = text.chars().collect();
        self.cursor = self.text.len();
    }

    /// Insert typed or pasted text. A pasted line break doesn't submit.
    pub fn insert(&mut self, text: &str) {
        for c in text.chars() {
            let c = if c.is_whitespace() { ' ' } else { c };
            if !c.is_control() {
                self.text.insert(self.cursor, c);
                self.cursor += 1;
            }
        }
    }

    /// Take the line, and remember it.
    pub fn submit(&mut self) -> String {
        let line = self.text();
        if !line.trim().is_empty() && self.history.last() != Some(&line) {
            self.history.push(line.clone());
        }
        self.at = self.history.len();
        self.draft.clear();
        self.set("");
        line
    }

    pub fn key(&mut self, key: KeyEvent) {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        match key.code {
            KeyCode::Char('a') if ctrl => self.cursor = 0,
            KeyCode::Char('e') if ctrl => self.cursor = self.text.len(),
            KeyCode::Char('u') if ctrl => {
                self.text.drain(..self.cursor);
                self.cursor = 0;
            }
            KeyCode::Char('k') if ctrl => self.text.truncate(self.cursor),
            KeyCode::Char('w') if ctrl => {
                let before = self.before_cursor();
                let kept = before
                    .trim_end()
                    .rfind(' ')
                    .map_or(0, |i| before[..=i].chars().count());
                self.text.drain(kept..self.cursor);
                self.cursor = kept;
            }
            KeyCode::Char(c) if !ctrl => self.insert(c.encode_utf8(&mut [0; 4])),
            KeyCode::Backspace if self.cursor > 0 => {
                self.cursor -= 1;
                self.text.remove(self.cursor);
            }
            KeyCode::Delete if self.cursor < self.text.len() => {
                self.text.remove(self.cursor);
            }
            KeyCode::Left => self.cursor = self.cursor.saturating_sub(1),
            KeyCode::Right => self.cursor = (self.cursor + 1).min(self.text.len()),
            KeyCode::Home => self.cursor = 0,
            KeyCode::End => self.cursor = self.text.len(),
            KeyCode::Up if self.at > 0 => {
                if self.at == self.history.len() {
                    self.draft = self.text();
                }
                self.at -= 1;
                self.set(&self.history[self.at].clone());
            }
            KeyCode::Down if self.at < self.history.len() => {
                self.at += 1;
                let line = self.history.get(self.at).unwrap_or(&self.draft).clone();
                self.set(&line);
            }
            KeyCode::Tab => self.complete(),
            _ => {}
        }
    }

    /// The commands the typed text could become.
    pub fn matches(&self) -> Vec<(String, String)> {
        let typed = self.text();
        let typed = typed.trim_start();
        if typed.is_empty() || typed.contains(' ') {
            return Vec::new();
        }
        let mut found = commands();
        found.retain(|(name, _)| name.starts_with(typed));
        found
    }

    /// Complete as far as the matching commands agree.
    fn complete(&mut self) {
        let found = self.matches();
        let Some((first, _)) = found.first() else {
            return;
        };
        let common = first
            .char_indices()
            .map(|(i, c)| i + c.len_utf8())
            .take_while(|end| {
                found
                    .iter()
                    .all(|(name, _)| name.starts_with(&first[..*end]))
            })
            .last()
            .unwrap_or(0);
        self.set(&first[..common]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn press(input: &mut Input, code: KeyCode) {
        input.key(KeyEvent::new(code, KeyModifiers::NONE));
    }

    fn ctrl(input: &mut Input, c: char) {
        input.key(KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL));
    }

    #[test]
    fn the_view_handles_what_would_act_on_itself() {
        assert_eq!(parse("start"), Typed::Start);
        assert_eq!(parse("  libre-cr stop "), Typed::Stop);
        assert_eq!(parse("restart"), Typed::Restart);
        assert_eq!(parse("exit"), Typed::Quit);
        assert_eq!(parse("   "), Typed::Nothing);
        assert_eq!(parse("logs -f"), Typed::Show(Tab::Log));
        assert_eq!(parse("browsers"), Typed::Show(Tab::Browsers));
        // It would wait for an answer nobody can type.
        assert!(matches!(parse("uninstall"), Typed::Say(_)));
        assert!(matches!(parse("uninstall --force"), Typed::Say(_)));
    }

    #[test]
    fn other_commands_run_with_their_arguments() {
        assert_eq!(
            parse("logs -n 5"),
            Typed::Run(vec!["logs".into(), "-n".into(), "5".into()])
        );
        assert_eq!(parse("libre-cr pair"), Typed::Run(vec!["pair".into()]));
    }

    #[test]
    fn mistakes_and_help_are_explained() {
        let Typed::Say(text) = parse("pear") else {
            panic!("should explain");
        };
        assert!(text.contains("unrecognized subcommand 'pear'"), "{text}");
        let Typed::Say(text) = parse("help logs") else {
            panic!("should explain");
        };
        assert!(text.contains("--follow"), "{text}");
    }

    #[test]
    fn every_listed_command_is_understood() {
        for (name, about) in commands() {
            assert!(!about.is_empty(), "{name} has no description");
            let line = if name == "unpair" { "unpair 1" } else { &name };
            assert!(!matches!(parse(line), Typed::Say(_)), "{name}");
        }
    }

    #[test]
    fn tab_completes_as_far_as_it_can() {
        let mut input = Input::default();
        input.insert("d");
        press(&mut input, KeyCode::Tab);
        assert_eq!(input.text(), "doctor");

        input.submit();
        input.insert("sta");
        press(&mut input, KeyCode::Tab);
        assert_eq!(input.text(), "sta", "start or status");
        input.insert("t");
        press(&mut input, KeyCode::Tab);
        assert_eq!(input.text(), "status");
    }

    #[test]
    fn history_keeps_the_unfinished_line() {
        let mut input = Input::default();
        input.insert("pair");
        input.submit();
        input.insert("doctor");
        input.submit();
        input.insert("sto");
        press(&mut input, KeyCode::Up);
        assert_eq!(input.text(), "doctor");
        press(&mut input, KeyCode::Up);
        press(&mut input, KeyCode::Up);
        assert_eq!(input.text(), "pair");
        press(&mut input, KeyCode::Down);
        press(&mut input, KeyCode::Down);
        press(&mut input, KeyCode::Down);
        assert_eq!(input.text(), "sto");
    }

    #[test]
    fn editing_in_the_middle_of_a_line() {
        let mut input = Input::default();
        input.insert("logs é 5");
        press(&mut input, KeyCode::Left);
        press(&mut input, KeyCode::Left);
        press(&mut input, KeyCode::Backspace);
        input.insert("-n");
        assert_eq!(input.text(), "logs -n 5");
        press(&mut input, KeyCode::End);
        ctrl(&mut input, 'w');
        assert_eq!(input.text(), "logs -n ");
        ctrl(&mut input, 'w');
        assert_eq!(input.text(), "logs ");
        ctrl(&mut input, 'u');
        assert_eq!(input.text(), "");
    }

    #[test]
    fn a_pasted_line_break_does_not_submit() {
        let mut input = Input::default();
        input.insert("logs\n-n 5\r\n");
        assert_eq!(input.text().trim_end(), "logs -n 5");
    }
}
