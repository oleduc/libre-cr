//! What `libre-cr start` shows in a terminal: the daemon's status, its log,
//! the paired browsers, a setup guide, and a command line.
//!
//! This process is the supervisor, as it is without the view. When a daemon is
//! already running elsewhere, the view attaches to that one and leaves it
//! running on the way out.
//!
//! Everything that happens arrives as a [`Msg`] in one loop, which redraws
//! after each. Typed commands run as `libre-cr` processes of their own, so they
//! behave and print as they do anywhere else, except for the ones that would
//! act on this process.

mod ansi;
mod guide;
mod input;
mod log;
mod status;
mod view;

use std::io::IsTerminal;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use libre_cr_common::http_api::PairedBrowser;
use ratatui::crossterm::event::{
    self, DisableBracketedPaste, EnableBracketedPaste, Event, KeyCode, KeyEvent, KeyEventKind,
    KeyModifiers,
};
use ratatui::crossterm::execute;
use ratatui::widgets::TableState;
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use tokio::sync::{oneshot, Notify};

use crate::commands::pair::PairingCode;
use crate::commands::{browsers, pair, start};
use crate::supervisor::SupervisorOutcome;
use crate::{logs, paths, proc};

use guide::{Guide, Step};
use input::{Input, Typed};
use log::{Log, LogLine};
use status::{Collector, Snapshot};

const HISTORY_LINES: usize = 200;
const STATUS_INTERVAL: Duration = Duration::from_secs(2);
/// While the daemon doesn't answer, so that it shows when it does.
const STATUS_INTERVAL_DOWN: Duration = Duration::from_millis(300);

/// Whether there is a terminal to draw on and someone in front of it. Not so
/// under a service manager, in a pipe, or in the background (`start &`), where
/// taking over the terminal would suspend the process.
pub fn has_terminal() -> bool {
    std::io::stdin().is_terminal()
        && std::io::stdout().is_terminal()
        && std::env::var_os("TERM").is_none_or(|term| term != "dumb")
        && in_foreground()
}

#[cfg(unix)]
fn in_foreground() -> bool {
    nix::unistd::tcgetpgrp(std::io::stdin()).is_ok_and(|group| group == nix::unistd::getpgrp())
}

#[cfg(not(unix))]
fn in_foreground() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tab {
    Log,
    Browsers,
    Setup,
}

impl Tab {
    const ALL: [Tab; 3] = [Tab::Log, Tab::Browsers, Tab::Setup];

    fn step(self, by: usize) -> Self {
        Self::ALL[(self as usize + by) % Self::ALL.len()]
    }
}

enum Msg {
    Terminal(Event),
    /// The terminal is gone, or we were told to stop.
    Quit,
    Log(Vec<LogLine>),
    Status(Box<Snapshot>),
    Note(String),
    Error(String),
    /// A line printed by a command.
    Output(String),
    /// A daemon turned out to be running already, under this supervisor.
    Attach(u32),
    /// Our own supervisor finished.
    Ended(Result<SupervisorOutcome>),
    Code(Result<PairingCode>, Option<u32>),
    Tick,
}

/// Whose daemon this is.
enum Daemon {
    None,
    /// Supervised by this process. `None` once it has been told to stop.
    Ours(Option<oneshot::Sender<()>>),
    /// Supervised by another process.
    Theirs(u32),
}

/// What to do once our daemon has stopped.
#[derive(PartialEq, Eq)]
enum Then {
    Stay,
    Start,
    Quit,
}

struct App {
    tx: UnboundedSender<Msg>,
    daemon: Daemon,
    then: Then,
    snapshot: Snapshot,
    /// Asks for a new snapshot right away.
    refresh: Arc<Notify>,
    watch_setup: Arc<AtomicBool>,
    /// Whether it has been settled if the guide opens by itself.
    greeted: bool,
    asking_for_code: bool,
    tab: Tab,
    log: Log,
    input: Input,
    browsers: TableState,
    /// The browser about to be unpaired, if the answer is yes.
    confirm: Option<PairedBrowser>,
    guide: Guide,
    done: bool,
}

impl App {
    fn new(tx: UnboundedSender<Msg>, extension: Option<PathBuf>) -> Self {
        Self {
            tx,
            daemon: Daemon::None,
            then: Then::Stay,
            snapshot: Snapshot::default(),
            refresh: Arc::new(Notify::new()),
            watch_setup: Arc::new(AtomicBool::new(true)),
            greeted: false,
            asking_for_code: false,
            tab: Tab::Log,
            log: Log::default(),
            input: Input::default(),
            browsers: TableState::default(),
            confirm: None,
            guide: Guide::new(extension),
            done: false,
        }
    }

    fn stopping(&self) -> bool {
        matches!(self.daemon, Daemon::Ours(None))
    }

    fn paired_browsers(&self) -> &[PairedBrowser] {
        self.snapshot.browsers.as_deref().unwrap_or_default()
    }

    fn handle(&mut self, msg: Msg) {
        match msg {
            Msg::Terminal(Event::Key(key)) if key.kind != KeyEventKind::Release => self.key(key),
            Msg::Terminal(Event::Paste(text)) if self.confirm.is_none() => self.input.insert(&text),
            // Resizing redraws, as everything does.
            Msg::Terminal(_) | Msg::Tick => {}
            Msg::Quit => self.leave(),
            Msg::Log(lines) => lines.into_iter().for_each(|line| self.log.log_line(line)),
            Msg::Status(snapshot) => self.update(*snapshot),
            Msg::Note(text) => self.log.note(&text),
            Msg::Error(text) => self.report(&text),
            Msg::Output(line) => self.log.output(&line),
            Msg::Attach(pid) => self.attach(pid),
            Msg::Ended(result) => self.ended(result),
            Msg::Code(result, issued_by) => {
                self.asking_for_code = false;
                // Asked for again with the next snapshot, if it failed.
                if let Ok(code) = result {
                    self.guide.set_code(code, issued_by);
                }
            }
        }
    }

    /// Show an error, whichever tab is open.
    fn report(&mut self, text: &str) {
        self.log.error(text);
        self.show(Tab::Log);
    }

    fn update(&mut self, snapshot: Snapshot) {
        self.snapshot = snapshot;
        match self.daemon {
            Daemon::Theirs(pid) if !proc::is_alive(pid) => {
                self.daemon = Daemon::None;
                self.log
                    .note("The daemon has stopped. `start` runs it here.");
            }
            Daemon::None => {
                // Someone started one elsewhere. The snapshot may be from just
                // before it ended, so look again.
                let theirs = self.snapshot.supervisor;
                if let Some(pid) = theirs.filter(|p| *p != std::process::id() && proc::is_alive(*p))
                {
                    self.attach(pid);
                }
            }
            _ => {}
        }
        if let (false, Some(setup)) = (self.greeted, &self.snapshot.setup) {
            self.greeted = true;
            if !setup.paired {
                self.show(Tab::Setup);
            }
        }
        self.watch_setup();
        self.ask_for_code();
        let count = self.paired_browsers().len();
        let selected = self.browsers.selected().unwrap_or(0);
        self.browsers
            .select((count > 0).then(|| selected.min(count.saturating_sub(1))));
    }

    fn watch_setup(&self) {
        let watch = !self.greeted || self.tab == Tab::Setup;
        self.watch_setup.store(watch, Ordering::Relaxed);
    }

    fn ask_for_code(&mut self) {
        if self.tab != Tab::Setup || self.asking_for_code || !self.guide.needs_code(&self.snapshot)
        {
            return;
        }
        self.asking_for_code = true;
        let (tx, issued_by) = (self.tx.clone(), self.snapshot.review);
        tokio::spawn(async move { tx.send(Msg::Code(pair::issue().await, issued_by)) });
    }

    fn show(&mut self, tab: Tab) {
        self.tab = tab;
        if tab == Tab::Setup {
            self.watch_setup();
            self.refresh.notify_one();
        }
    }

    // --- the daemon -------------------------------------------------------

    fn start(&mut self) {
        match self.daemon {
            Daemon::Ours(Some(_)) => return self.log.note("The daemon is already running."),
            Daemon::Ours(None) => {
                // It's stopping. Start again after that, unless we're leaving.
                if self.then != Then::Quit {
                    self.then = Then::Start;
                }
                return;
            }
            Daemon::Theirs(pid) if proc::is_alive(pid) => {
                return self.log.note(&format!(
                    "The daemon is already running, started by another process (PID {pid})."
                ));
            }
            _ => {}
        }
        let (cancel, cancelled) = oneshot::channel();
        self.daemon = Daemon::Ours(Some(cancel));
        let tx = self.tx.clone();
        tokio::spawn(async move {
            let say = |note: String| {
                let _ = tx.send(Msg::Note(note));
            };
            let existing =
                start::resolve_existing(&paths::supervisor_pid_file(), &paths::pid_file(), say)
                    .await;
            let end = match existing {
                Ok(Some(pid)) => Msg::Attach(pid),
                Err(e) => Msg::Ended(Err(e)),
                Ok(None) => {
                    say("Starting the daemon. It stops when you quit.".into());
                    if let Err(e) = start::announce_start().await {
                        let _ = tx.send(Msg::Error(format!("{e:#}")));
                    }
                    Msg::Ended(start::supervise(cancelled).await)
                }
            };
            let _ = tx.send(end);
        });
    }

    fn attach(&mut self, pid: u32) {
        self.daemon = Daemon::Theirs(pid);
        self.log.note(&format!(
            "The daemon runs in another process (PID {pid}). Quitting leaves it running."
        ));
        if self.then == Then::Quit {
            self.done = true;
        }
        self.then = Then::Stay;
    }

    /// Tell our own daemon to stop. False if there is none.
    fn stop_ours(&mut self, then: Then) -> bool {
        let Daemon::Ours(cancel) = &mut self.daemon else {
            return false;
        };
        if let Some(cancel) = cancel.take() {
            let _ = cancel.send(());
        }
        // Leaving is final.
        if self.then != Then::Quit {
            self.then = then;
        }
        true
    }

    fn ended(&mut self, result: Result<SupervisorOutcome>) {
        self.daemon = Daemon::None;
        self.refresh.notify_one();
        match result {
            Ok(SupervisorOutcome::ShutdownRequested) => match self.then {
                Then::Stay => self.log.note("The daemon has stopped. `start` runs it again."),
                Then::Start | Then::Quit => {}
            },
            Ok(SupervisorOutcome::Clean) => self.log.note("The daemon ended by itself."),
            Ok(SupervisorOutcome::BudgetExhausted { restarts }) => self.report(&format!(
                "The daemon crashed {restarts} times within a minute, so it is no longer restarted. \
                 `start` tries again."
            )),
            Err(e) => self.report(&format!("{e:#}")),
        }
        match std::mem::replace(&mut self.then, Then::Stay) {
            Then::Stay => {}
            Then::Start => self.start(),
            Then::Quit => self.done = true,
        }
    }

    fn restart(&mut self) {
        if self.stop_ours(Then::Start) {
            return;
        }
        let Daemon::Theirs(_) = self.daemon else {
            return self.start();
        };
        // Its supervisor replaces a daemon that ends without being asked to,
        // so the new one still belongs to the process that started it.
        let (tx, refresh) = (self.tx.clone(), self.refresh.clone());
        tokio::spawn(async move {
            let msg = match proc::read_pid_file(&paths::pid_file()) {
                Ok(Some(pid)) if proc::terminate_and_wait(pid, Duration::from_secs(5)).await => {
                    Msg::Note("Restarted the daemon, in the process that runs it.".into())
                }
                Ok(Some(pid)) => Msg::Error(format!("The daemon (PID {pid}) did not stop.")),
                Ok(None) => Msg::Note("The daemon is just being restarted.".into()),
                Err(e) => Msg::Error(format!("{e:#}")),
            };
            let _ = tx.send(msg);
            refresh.notify_one();
        });
    }

    /// Close the view once our daemon has stopped. Closing the terminal asks
    /// for this several times over.
    fn leave(&mut self) {
        if !self.stop_ours(Then::Quit) {
            self.done = true;
        }
    }

    /// The user's own wish. The second time, don't wait for the daemon: it is
    /// killed.
    fn quit(&mut self) {
        if self.then == Then::Quit {
            self.done = true;
        }
        self.leave();
    }

    // --- the keyboard -----------------------------------------------------

    fn key(&mut self, key: KeyEvent) {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let shift = key.modifiers.contains(KeyModifiers::SHIFT);
        let empty = self.input.text().is_empty();
        if ctrl && key.code == KeyCode::Char('c') {
            return self.quit();
        }
        if let Some(browser) = self.confirm.take() {
            if matches!(key.code, KeyCode::Char('y' | 'Y')) {
                self.unpair(browser);
            }
            return;
        }
        match key.code {
            KeyCode::Char('d') if ctrl && empty => self.quit(),
            KeyCode::Enter => self.submit(),
            KeyCode::Tab if empty => self.show(self.tab.step(1)),
            KeyCode::BackTab => self.show(self.tab.step(2)),
            KeyCode::Esc if !empty => {
                self.input.submit();
            }
            KeyCode::Esc => {
                self.log.follow();
                self.show(Tab::Log);
            }
            KeyCode::PageUp if self.tab == Tab::Log => self.log.scroll_pages(1),
            KeyCode::PageDown if self.tab == Tab::Log => self.log.scroll_pages(-1),
            KeyCode::PageUp if self.tab == Tab::Setup => self.guide.scroll(-5),
            KeyCode::PageDown if self.tab == Tab::Setup => self.guide.scroll(5),
            KeyCode::Up if shift && self.tab == Tab::Log => self.log.scroll(1),
            KeyCode::Down if shift && self.tab == Tab::Log => self.log.scroll(-1),
            KeyCode::Up if empty && self.tab == Tab::Browsers => self.browsers.select_previous(),
            KeyCode::Down if empty && self.tab == Tab::Browsers => {
                let last = self.paired_browsers().len().saturating_sub(1);
                let next = self.browsers.selected().map_or(0, |i| i + 1);
                self.browsers.select(Some(next.min(last)));
            }
            KeyCode::Delete | KeyCode::Backspace if empty && self.tab == Tab::Browsers => {
                let selected = self.browsers.selected();
                self.confirm = selected.and_then(|i| self.paired_browsers().get(i).cloned());
            }
            KeyCode::Left if empty && self.tab == Tab::Setup => self.guide.set_loaded(false),
            _ => self.input.key(key),
        }
    }

    fn submit(&mut self) {
        let line = self.input.submit();
        let typed = input::parse(&line);
        match typed {
            Typed::Nothing => {
                let step = self.snapshot.setup.as_ref().map(|s| self.guide.step(s));
                if self.tab == Tab::Setup && step == Some(Step::Load) {
                    self.guide.set_loaded(true);
                    self.ask_for_code();
                }
                return;
            }
            Typed::Show(tab) => {
                // `logs` is about the newest lines.
                if tab == Tab::Log {
                    self.log.follow();
                }
                return self.show(tab);
            }
            Typed::Quit => return self.quit(),
            _ => {}
        }
        self.show(Tab::Log);
        self.log.follow();
        self.log.command(&line);
        match typed {
            Typed::Start => self.start(),
            Typed::Restart => self.restart(),
            Typed::Stop => {
                if !self.stop_ours(Then::Stay) {
                    self.run(vec!["stop".into()]);
                }
            }
            Typed::Clear => self.log.clear(),
            Typed::Help => self.help(),
            Typed::Say(text) => self.log.output(&text),
            Typed::Run(args) => self.run(args),
            Typed::Nothing | Typed::Show(_) | Typed::Quit => {}
        }
    }

    fn help(&mut self) {
        for (name, about) in input::commands() {
            self.log
                .output(&format!("\u{1b}[36m{name:<10}\u{1b}[0m {about}"));
        }
        self.log.output("`help <command>` tells more about one.");
    }

    fn unpair(&mut self, browser: PairedBrowser) {
        let (tx, refresh) = (self.tx.clone(), self.refresh.clone());
        tokio::spawn(async move {
            let _ = tx.send(match browsers::remove(browser.id).await {
                Ok(()) => Msg::Note(format!("Unpaired {}.", browser.name)),
                Err(e) => Msg::Error(format!("{e:#}")),
            });
            refresh.notify_one();
        });
    }

    /// Run `libre-cr` with these arguments and show what it prints.
    fn run(&mut self, args: Vec<String>) {
        let (tx, refresh) = (self.tx.clone(), self.refresh.clone());
        tokio::spawn(async move {
            if let Err(e) = run_command(&args, &tx).await {
                let _ = tx.send(Msg::Error(format!("{e:#}")));
            }
            refresh.notify_one();
        });
    }
}

async fn run_command(args: &[String], tx: &UnboundedSender<Msg>) -> Result<()> {
    let program = std::env::current_exe().context("find the libre-cr program")?;
    let mut child = tokio::process::Command::new(&program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("run {}", program.display()))?;
    let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
    tokio::join!(pass_on(stdout, tx), pass_on(stderr, tx));
    // A command that fails has said why.
    child.wait().await?;
    Ok(())
}

async fn pass_on(output: Option<impl AsyncRead + Unpin>, tx: &UnboundedSender<Msg>) {
    let Some(output) = output else {
        return;
    };
    let mut lines = BufReader::new(output).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let _ = tx.send(Msg::Output(line));
    }
}

/// In the order of the names the Log tab gives them.
fn log_files() -> [PathBuf; 3] {
    [
        paths::review_log_file(),
        paths::supervisor_log_file(),
        paths::code_log_file(),
    ]
}

/// The end of the logs.
async fn recent_log() -> Vec<LogLine> {
    let mut all = Vec::new();
    for (source, file) in log_files().iter().enumerate() {
        let lines = logs::read_last_lines(file, HISTORY_LINES)
            .await
            .unwrap_or_default();
        all.extend(lines.into_iter().map(|line| (source, line)));
    }
    let mut all = in_order(all);
    all.split_off(all.len().saturating_sub(HISTORY_LINES))
}

/// Merge lines of several files into the order they were written in.
fn in_order(lines: Vec<(usize, String)>) -> Vec<LogLine> {
    let mut last = None;
    let mut timed: Vec<_> = lines
        .into_iter()
        .map(|(source, line)| {
            let line = LogLine::parse(source, &line);
            // A line without a time belongs to the one before it in its file.
            last = match (line.at, last) {
                (Some(at), _) => Some((source, at)),
                (None, Some((of, at))) if of == source => Some((of, at)),
                _ => None,
            };
            (last.map(|(_, at)| at), line)
        })
        .collect();
    timed.sort_by_key(|(at, _)| *at);
    timed.into_iter().map(|(_, line)| line).collect()
}

/// Open the view, and start the daemon unless it's running. `notice` is shown
/// first.
pub async fn run(notice: Option<&str>) -> Result<()> {
    let (tx, mut rx) = unbounded_channel();
    let extension = std::env::current_exe()
        .ok()
        .and_then(|program| guide::find_extension(&program));
    let mut app = App::new(tx.clone(), extension);

    // Follow first: a line written in between is shown twice, not lost.
    let mut follower = logs::Follower::at_end(&log_files());
    app.handle(Msg::Log(recent_log().await));
    if let Some(notice) = notice {
        app.log.note(notice);
    }

    let mut terminal = ratatui::try_init().context("open the terminal")?;
    let _ = execute!(std::io::stdout(), EnableBracketedPaste);
    // Listen before starting, so that a daemon never outlives a `stop`.
    spawn_signals(tx.clone());
    spawn_reader(tx.clone());
    spawn_status(&app);
    tokio::spawn(async move {
        loop {
            let lines = in_order(follower.poll().await);
            if !lines.is_empty() && tx.send(Msg::Log(lines)).is_err() {
                return;
            }
            tokio::time::sleep(logs::FOLLOW_INTERVAL).await;
        }
    });
    app.start();

    while !app.done {
        if terminal.draw(|frame| view::draw(frame, &mut app)).is_err() {
            // The terminal is gone. The daemon still has to be stopped.
            app.leave();
        }
        let Some(msg) = rx.recv().await else {
            break;
        };
        app.handle(msg);
        // One drawing for everything that has come in.
        while let Ok(msg) = rx.try_recv() {
            app.handle(msg);
        }
    }

    let _ = execute!(std::io::stdout(), DisableBracketedPaste);
    ratatui::restore();
    match app.daemon {
        Daemon::Theirs(pid) if proc::is_alive(pid) => println!(
            "libre-cr: still running in another process (PID {pid}). `libre-cr stop` stops it."
        ),
        _ => println!("libre-cr: stopped."),
    }
    Ok(())
}

fn spawn_status(app: &App) {
    let mut collector = Collector::new(app.watch_setup.clone());
    let (tx, refresh) = (app.tx.clone(), app.refresh.clone());
    tokio::spawn(async move {
        loop {
            let snapshot = Box::new(collector.collect().await);
            let interval = match snapshot.health {
                Some(_) => STATUS_INTERVAL,
                None => STATUS_INTERVAL_DOWN,
            };
            if tx.send(Msg::Status(snapshot)).is_err() {
                return;
            }
            let _ = tokio::time::timeout(interval, refresh.notified()).await;
        }
    });
    let tx = app.tx.clone();
    tokio::spawn(async move {
        // Keeps the uptime moving.
        while tx.send(Msg::Tick).is_ok() {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    });
}

fn spawn_reader(tx: UnboundedSender<Msg>) {
    // A thread of its own: a read can't be cancelled, and the runtime would
    // wait for it at the end.
    std::thread::spawn(move || loop {
        let msg = match event::read() {
            Ok(event) => Msg::Terminal(event),
            Err(_) => Msg::Quit,
        };
        let last = matches!(msg, Msg::Quit);
        if tx.send(msg).is_err() || last {
            return;
        }
    });
}

#[cfg(unix)]
fn spawn_signals(tx: UnboundedSender<Msg>) {
    use tokio::signal::unix::{signal, SignalKind};
    for kind in [
        SignalKind::terminate(),
        SignalKind::interrupt(),
        SignalKind::hangup(),
    ] {
        let Ok(mut signals) = signal(kind) else {
            continue;
        };
        let tx = tx.clone();
        tokio::spawn(async move {
            while signals.recv().await.is_some() {
                let _ = tx.send(Msg::Quit);
            }
        });
    }
}

#[cfg(windows)]
fn spawn_signals(tx: UnboundedSender<Msg>) {
    tokio::spawn(async move {
        while tokio::signal::ctrl_c().await.is_ok() {
            let _ = tx.send(Msg::Quit);
        }
    });
}
