//! Drawing the interactive view.

use chrono::Utc;
use ratatui::layout::{Alignment, Constraint, Layout, Rect};
use ratatui::style::{Color, Style, Stylize};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Cell, Clear, Padding, Paragraph, Row, Table, Wrap};
use ratatui::Frame;
use unicode_width::UnicodeWidthChar;

use super::guide::Step;
use super::{App, Daemon, Tab, Then};
use crate::commands::browsers;

const PROMPT: &str = "› ";

pub fn draw(frame: &mut Frame, app: &mut App) {
    let [status, tabs, main, input, hint] = Layout::vertical([
        Constraint::Length(4),
        Constraint::Length(2),
        Constraint::Min(1),
        Constraint::Length(3),
        Constraint::Length(1),
    ])
    .areas(frame.area());
    draw_status(frame, app, status);
    draw_tabs(frame, app, tabs);
    let main = main.inner(ratatui::layout::Margin::new(1, 0));
    match app.tab {
        Tab::Log => {
            let rows = app.log.rows(main.width, main.height);
            frame.render_widget(Paragraph::new(rows), main);
        }
        Tab::Browsers => draw_browsers(frame, app, main),
        Tab::Setup => {
            let rows = app.guide.rows(&app.snapshot, main.width, main.height);
            frame.render_widget(Paragraph::new(rows), main);
        }
    }
    draw_input(frame, app, input);
    frame.render_widget(
        Paragraph::new(hints(app)),
        hint.inner(ratatui::layout::Margin::new(2, 0)),
    );
    if app.confirm.is_some() {
        draw_confirm(frame, app);
    }
}

fn frame_block() -> Block<'static> {
    Block::bordered()
        .border_type(BorderType::Rounded)
        .border_style(Style::new().fg(Color::DarkGray))
        .padding(Padding::horizontal(1))
}

/// The daemon's state in a word, and its color.
fn state(app: &App) -> (Color, &'static str) {
    let snapshot = &app.snapshot;
    if app.stopping() {
        return match app.then {
            Then::Start => (Color::Yellow, "Restarting…"),
            _ => (Color::Yellow, "Stopping…"),
        };
    }
    if matches!(app.daemon, Daemon::None) {
        return (Color::Red, "Stopped");
    }
    if snapshot.health.is_some() && snapshot.review.is_some() {
        return (Color::Green, "Running");
    }
    // A daemon needs a moment before it answers.
    let new = snapshot
        .run
        .as_ref()
        .is_none_or(|run| (Utc::now() - run.since).num_seconds() < 15);
    if new {
        (Color::Yellow, "Starting…")
    } else {
        (Color::Red, "Not answering")
    }
}

fn draw_status(frame: &mut Frame, app: &App, area: Rect) {
    let snapshot = &app.snapshot;
    let (color, word) = state(app);
    let mut first = vec![
        Span::styled("● ", color),
        Span::styled(word, Style::new().fg(color)).bold(),
    ];
    let mut second = Vec::new();
    if let (Some(health), false) = (&snapshot.health, matches!(app.daemon, Daemon::None)) {
        if let Some(endpoint) = &snapshot.endpoint {
            first.push(format!("   {endpoint}").into());
        }
        if let Some(run) = &snapshot.run {
            let up = uptime((Utc::now() - run.since).num_seconds());
            first.push(format!("   up {up}").dark_gray());
            let restarts = match run.restarts {
                0 => String::new(),
                1 => "   restarted once".into(),
                n => format!("   restarted {n} times"),
            };
            first.push(restarts.yellow());
        }
        second.push(format!("review daemon {}", health.version));
        second.push(
            match (&health.code_daemon.version, health.code_daemon.connected) {
                (Some(version), true) => format!("code daemon {version}"),
                (_, true) => "code daemon connected".into(),
                (_, false) => "code daemon not connected".into(),
            },
        );
    }
    if let Some(pid) = snapshot.review {
        second.push(format!("PID {pid}"));
    }
    second.push(match app.daemon {
        Daemon::None => "`start` runs it".into(),
        Daemon::Ours(_) => "started here".into(),
        Daemon::Theirs(pid) => format!("started by process {pid}"),
    });
    let title = Line::from(vec![
        " Libre CR ".cyan().bold(),
        concat!(env!("CARGO_PKG_VERSION"), " ").dark_gray(),
    ]);
    frame.render_widget(
        Paragraph::new(vec![
            Line::from(first),
            Line::from(second.join(" · ").dark_gray()),
        ])
        .block(frame_block().title(title)),
        area,
    );
}

fn uptime(seconds: i64) -> String {
    let (m, h) = (seconds / 60, seconds / 3600);
    match seconds {
        ..60 => format!("{}s", seconds.max(0)),
        60..3600 => format!("{m}m"),
        3600..86400 => format!("{h}h {}m", m % 60),
        _ => format!("{}d {}h", h / 24, h % 24),
    }
}

fn draw_tabs(frame: &mut Frame, app: &App, area: Rect) {
    let mut spans = Vec::new();
    for tab in Tab::ALL {
        let name = match tab {
            Tab::Log => " Log ".to_string(),
            Tab::Browsers => match app.paired_browsers().len() {
                0 => " Browsers ".into(),
                n => format!(" Browsers {n} "),
            },
            Tab::Setup => " Setup ".into(),
        };
        spans.push(" ".into());
        spans.push(if tab == app.tab {
            name.black().on_cyan().bold()
        } else {
            name.dark_gray()
        });
    }
    frame.render_widget(Line::from(spans), area);
}

fn draw_browsers(frame: &mut Frame, app: &mut App, area: Rect) {
    if app.paired_browsers().is_empty() {
        let text = match (&app.snapshot.browsers, &app.snapshot.health) {
            (None, None) => "The daemon isn't running.",
            (None, Some(_)) => {
                "This daemon is older and doesn't list browsers. `restart` after updating it."
            }
            _ => {
                "No browser to show. One that paired with an older version appears here the next \
                 time you use it: reload a pull request in it. To pair another, type `pair`."
            }
        };
        frame.render_widget(
            Paragraph::new(text.dark_gray()).wrap(Wrap { trim: false }),
            area,
        );
        return;
    }
    let rows: Vec<Row> = app
        .paired_browsers()
        .iter()
        .map(|b| {
            let active = browsers::last_active(b);
            Row::new([
                Cell::from(b.id.to_string().dark_gray()),
                Cell::from(b.name.clone()),
                Cell::from(browsers::paired(b).dark_gray()),
                Cell::from(if active == "just now" {
                    active.green()
                } else {
                    active.dark_gray()
                }),
            ])
        })
        .collect();
    let table = Table::new(
        rows,
        [
            Constraint::Length(4),
            Constraint::Min(16),
            Constraint::Length(13),
            Constraint::Length(13),
        ],
    )
    .header(
        Row::new(["No.", "Browser", "Paired", "Last active"])
            .bold()
            .bottom_margin(1),
    )
    .column_spacing(2)
    .highlight_symbol("▸ ")
    .row_highlight_style(Style::new().bold().fg(Color::Cyan));
    frame.render_stateful_widget(table, area, &mut app.browsers);
}

fn draw_input(frame: &mut Frame, app: &App, area: Rect) {
    let mut block = frame_block();
    if app.tab == Tab::Log && app.log.scrolled() > 0 {
        let below = format!(" {} more below · Esc goes there ", app.log.scrolled());
        block = block.title_top(Line::from(below.yellow()).alignment(Alignment::Right));
    }
    let inner = block.inner(area);
    frame.render_widget(block, area);
    let [prompt, text] =
        Layout::horizontal([Constraint::Length(2), Constraint::Min(1)]).areas(inner);
    frame.render_widget(PROMPT.cyan().bold(), prompt);

    let typed = app.input.text();
    if typed.is_empty() {
        frame.render_widget("Type a command, or help".dark_gray(), text);
    }
    // Keep the cursor in sight in a line that's too long. In `usize`, because
    // a pasted line can be longer than any screen.
    let cursor = Span::raw(app.input.before_cursor()).width();
    let room = usize::from(text.width).saturating_sub(1);
    let mut hidden = 0;
    let visible: String = typed
        .chars()
        .skip_while(|c| {
            let hide = cursor - hidden.min(cursor) > room;
            hidden += if hide { c.width().unwrap_or(0) } else { 0 };
            hide
        })
        .take(room + 1)
        .collect();
    frame.render_widget(Paragraph::new(visible), text);
    if app.confirm.is_none() {
        let x = cursor.saturating_sub(hidden).min(room) as u16;
        frame.set_cursor_position((text.x + x, text.y));
    }
}

/// What the keys do now, or the commands that match what is being typed.
fn hints(app: &App) -> Line<'static> {
    let found = app.input.matches();
    if !found.is_empty() {
        if let [(name, about)] = &found[..] {
            return Line::from(vec![name.clone().cyan(), format!("  {about}").dark_gray()]);
        }
        let names = found.into_iter().map(|(name, _)| name.cyan());
        return Line::from_iter(names.flat_map(|name| [name, "  ".into()]));
    }
    let keys: &[(&str, &str)] = match app.tab {
        Tab::Log => &[
            ("Tab", "next tab"),
            ("PgUp/PgDn", "scroll"),
            ("↑↓", "history"),
        ],
        Tab::Browsers => &[("Tab", "next tab"), ("↑↓", "select"), ("Del", "unpair")],
        Tab::Setup => {
            let setup = app.snapshot.setup.as_ref();
            match setup.map(|s| app.guide.step(s)) {
                Some(Step::Load) => &[("Tab", "next tab"), ("Enter", "it's loaded")],
                Some(Step::Pair) => &[("Tab", "next tab"), ("←", "back")],
                _ => &[("Tab", "next tab")],
            }
        }
    };
    let quit = match (&app.daemon, app.stopping()) {
        (_, true) if app.then == Then::Quit => "quit without waiting",
        (Daemon::Ours(_), _) => "stop and quit",
        _ => "quit",
    };
    let more: &[_] = match app.tab {
        Tab::Setup if app.guide.scrolls() => &[("PgUp/PgDn", "scroll")],
        _ => &[],
    };
    let mut spans = Vec::new();
    for (key, does) in more.iter().chain(keys).chain(&[("Ctrl+C", quit)]) {
        spans.push(Span::from(*key).bold());
        spans.push(format!(" {does}   ").dark_gray());
    }
    Line::from(spans)
}

fn draw_confirm(frame: &mut Frame, app: &App) {
    let Some(browser) = &app.confirm else {
        return;
    };
    let means = if browser.paired_at.is_some() {
        "It loses access until you pair it again."
    } else {
        "These share one key, so all of them lose access until you pair them again."
    };
    let text = vec![
        Line::from(format!("Unpair {}?", browser.name).bold()),
        Line::from(means),
        Line::default(),
        Line::from(vec![
            "y".red().bold(),
            " unpair   ".into(),
            "any other key".bold(),
            " cancel".into(),
        ]),
    ];
    let screen = frame.area();
    let area = screen.centered(
        Constraint::Length(56.min(screen.width)),
        Constraint::Length(7.min(screen.height)),
    );
    frame.render_widget(Clear, area);
    frame.render_widget(
        Paragraph::new(text)
            .wrap(Wrap { trim: false })
            .block(frame_block().border_style(Style::new().fg(Color::Red))),
        area,
    );
}

#[cfg(test)]
mod tests {
    use super::super::status::{Run, Setup};
    use super::super::Msg;
    use super::*;
    use libre_cr_common::http_api::{CodeDaemonHealth, HealthResponse, PairedBrowser};
    use ratatui::backend::TestBackend;
    use ratatui::crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers};
    use ratatui::Terminal;

    fn app() -> App {
        let (tx, _) = tokio::sync::mpsc::unbounded_channel();
        let mut app = App::new(tx, Some("/home/someone/projects/libre-cr/extension".into()));
        app.daemon = Daemon::Theirs(std::process::id());
        app
    }

    fn snapshot() -> super::super::Snapshot {
        super::super::Snapshot {
            supervisor: Some(std::process::id()),
            review: Some(4012),
            endpoint: Some("http://127.0.0.1:8765".into()),
            health: Some(HealthResponse {
                ok: true,
                version: "0.2.0".into(),
                protocol_version: 2,
                code_daemon: CodeDaemonHealth {
                    connected: true,
                    version: Some("0.2.0".into()),
                },
            }),
            run: Some(Run {
                pid: 4012,
                since: Utc::now() - chrono::Duration::minutes(133),
                restarts: 2,
            }),
            browsers: Some(vec![]),
            setup: Some(Setup {
                paired: true,
                model: Some("m".into()),
                opened_pr: true,
            }),
        }
    }

    fn press(app: &mut App, code: KeyCode) {
        app.handle(Msg::Terminal(Event::Key(KeyEvent::new(
            code,
            KeyModifiers::NONE,
        ))));
    }

    fn screen(app: &mut App, width: u16, height: u16) -> String {
        let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
        terminal.draw(|frame| draw(frame, app)).unwrap();
        terminal.backend().to_string()
    }

    #[test]
    fn the_status_says_how_the_daemon_is() {
        let mut app = app();
        app.handle(Msg::Status(Box::new(snapshot())));
        let shown = screen(&mut app, 100, 24);
        for part in [
            "● Running",
            "http://127.0.0.1:8765",
            "up 2h 13m",
            "restarted 2 times",
            "started by process",
        ] {
            assert!(shown.contains(part), "{part} in\n{shown}");
        }
        app.handle(Msg::Status(Box::new(super::super::Snapshot {
            health: None,
            ..snapshot()
        })));
        assert!(screen(&mut app, 100, 24).contains("● Not answering"));
    }

    #[test]
    fn the_first_step_fits_a_small_terminal() {
        let mut app = app();
        let mut new = snapshot();
        new.setup = Some(Setup {
            paired: false,
            model: None,
            opened_pr: false,
        });
        app.handle(Msg::Status(Box::new(new)));
        let shown = screen(&mut app, 80, 24);
        assert!(shown.contains("Load the extension"), "{shown}");
        // Even with the build to do, and paths that wrap.
        assert!(shown.contains("pnpm build"), "{shown}");
        assert!(shown.contains("Press Enter when it's loaded."), "{shown}");
    }

    #[test]
    fn a_step_too_tall_for_the_terminal_scrolls() {
        let mut app = app();
        let mut new = snapshot();
        new.setup = Some(Setup {
            paired: false,
            model: None,
            opened_pr: false,
        });
        app.handle(Msg::Status(Box::new(new)));
        let first = screen(&mut app, 60, 20);
        assert!(first.contains("Load the extension"), "{first}");
        assert!(first.contains("PgUp/PgDn scroll"), "{first}");
        assert!(!first.contains("Press Enter when"), "{first}");
        let mut all = first;
        for _ in 0..4 {
            press(&mut app, KeyCode::PageDown);
            all += &screen(&mut app, 60, 20);
        }
        assert!(all.contains("manifest.json"), "{all}");
        let last = screen(&mut app, 60, 20);
        assert!(last.contains("Press Enter when it's loaded."), "{last}");
        // The next step starts at its top.
        press(&mut app, KeyCode::PageUp);
        app.guide.set_loaded(true);
        assert!(screen(&mut app, 60, 20).contains("▸ 2"));
    }

    #[test]
    fn a_very_long_line_shows_the_part_around_the_cursor() {
        let mut app = app();
        let line = format!("{}end", "x".repeat(65_533));
        app.handle(Msg::Terminal(Event::Paste(line)));
        assert!(screen(&mut app, 80, 24).contains("xxend "));
        app.handle(Msg::Terminal(Event::Paste("界".repeat(9))));
        assert!(screen(&mut app, 80, 24).contains("end界"));
    }

    #[test]
    fn typing_logs_goes_back_to_the_newest_lines() {
        let mut app = app();
        (0..99).for_each(|i| app.log.note(&format!("line {i}")));
        for typed in ["logs", "logs -f"] {
            screen(&mut app, 80, 24);
            press(&mut app, KeyCode::PageUp);
            assert!(!screen(&mut app, 80, 24).contains("line 98"));
            app.handle(Msg::Terminal(Event::Paste(typed.into())));
            press(&mut app, KeyCode::Enter);
            assert!(screen(&mut app, 80, 24).contains("line 98"), "{typed}");
        }
    }

    #[test]
    fn only_the_user_can_quit_without_waiting_for_the_daemon() {
        let mut app = app();
        let (cancel, mut cancelled) = tokio::sync::oneshot::channel();
        app.daemon = Daemon::Ours(Some(cancel));
        // What closing the terminal does.
        for _ in 0..3 {
            app.handle(Msg::Quit);
        }
        assert!(cancelled.try_recv().is_ok(), "the daemon is told to stop");
        assert!(!app.done, "and waited for");
        app.handle(Msg::Terminal(Event::Key(KeyEvent::new(
            KeyCode::Char('c'),
            KeyModifiers::CONTROL,
        ))));
        assert!(app.done);
    }

    #[test]
    fn unpairing_asks_first_and_says_what_it_does() {
        let mut app = app();
        let mut now = snapshot();
        let browser = |id, name: &str, paired_at| PairedBrowser {
            id,
            name: name.into(),
            paired_at,
            last_active_at: Utc::now().timestamp_millis(),
        };
        now.browsers = Some(vec![
            browser(4, "Firefox on macOS", Some(0)),
            browser(2, "Browsers paired earlier", None),
        ]);
        app.handle(Msg::Status(Box::new(now)));
        press(&mut app, KeyCode::Tab);
        press(&mut app, KeyCode::Down);
        press(&mut app, KeyCode::Down);
        press(&mut app, KeyCode::Delete);
        let shown = screen(&mut app, 80, 24);
        assert!(shown.contains("Unpair Browsers paired earlier?"), "{shown}");
        assert!(shown.contains("all of them lose access"), "{shown}");
        press(&mut app, KeyCode::Enter);
        assert!(app.confirm.is_none(), "only y unpairs");
    }

    #[test]
    fn it_draws_at_any_size() {
        let mut app = app();
        app.handle(Msg::Status(Box::new(snapshot())));
        app.log.output("some text");
        press(&mut app, KeyCode::Char('x'));
        for (width, height) in [(1, 1), (3, 40), (200, 2), (10, 10)] {
            for _ in Tab::ALL {
                screen(&mut app, width, height);
                app.show(app.tab.step(1));
            }
        }
    }
}
