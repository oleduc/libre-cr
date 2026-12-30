//! `libre-cr start` in a real terminal, with the real daemons and a home of
//! its own.

#![cfg(unix)]

mod common;

use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::build::built_bin;
use common::give_up_at;
use nix::libc;
use nix::sys::signal::{kill, Signal};
use nix::unistd::Pid;
use serde_json::{json, Value};

struct Home {
    dir: tempfile::TempDir,
    bin: PathBuf,
}

impl Home {
    fn new() -> Self {
        for name in ["libre-cr", "libre-cr-review", "libre-cr-code"] {
            assert!(built_bin(name).is_some(), "{name} should build");
        }
        let bin = built_bin("libre-cr").unwrap().parent().unwrap().into();
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join(".config/libre-cr");
        std::fs::create_dir_all(&config).unwrap();
        // The developer's own daemon may have the usual port.
        std::fs::write(config.join("review.toml"), "[server]\nport = 0\n").unwrap();
        Self { dir, bin }
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(self.bin.join("libre-cr"));
        let path = std::env::var("PATH").unwrap();
        command
            .args(args)
            .env("HOME", self.dir.path())
            .env("PATH", format!("{}:{path}", self.bin.display()))
            .env("TERM", "xterm-256color")
            .env_remove("XDG_CONFIG_HOME")
            .env_remove("XDG_STATE_HOME")
            .env_remove("XDG_DATA_HOME")
            .env_remove("RUST_LOG");
        command
    }

    fn read(&self, file: &str) -> Option<String> {
        let text = std::fs::read_to_string(self.dir.path().join(file)).ok()?;
        Some(text.trim().to_string())
    }

    fn pid(&self, name: &str) -> Option<i32> {
        self.read(&format!(".local/state/libre-cr/run/{name}.pid"))?
            .parse()
            .ok()
    }

    async fn api(&self, method: &str, path: &str, body: Value) -> Value {
        let endpoint = self.read(".config/libre-cr/endpoint").unwrap();
        let mut request = reqwest::Client::new()
            .request(method.parse().unwrap(), format!("{endpoint}{path}"))
            .json(&body);
        if path != "/v1/pair" {
            request = request.bearer_auth(self.read(".config/libre-cr/token").unwrap());
        }
        let resp = request.send().await.unwrap();
        assert!(resp.status().is_success(), "{path}: {}", resp.status());
        resp.json().await.unwrap_or_default()
    }

    async fn pair_firefox(&self, code: &str) {
        let endpoint = self.read(".config/libre-cr/endpoint").unwrap();
        let resp = reqwest::Client::new()
            .post(format!("{endpoint}/v1/pair"))
            .header(
                "user-agent",
                "Mozilla/5.0 (X11; Linux x86_64) Firefox/150.0",
            )
            .json(&json!({"code": code, "extension_origin": "moz-extension://1b2c"}))
            .send()
            .await
            .unwrap();
        assert!(resp.status().is_success());
    }
}

/// A program that doesn't outlive the test, however that ends.
struct Program(Child);

impl Drop for Program {
    fn drop(&mut self) {
        // Asked nicely, it stops its daemon too.
        let _ = kill(Pid::from_raw(self.0.id() as i32), Signal::SIGTERM);
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while matches!(self.0.try_wait(), Ok(None)) {
            if std::time::Instant::now() > deadline {
                let _ = self.0.kill();
                let _ = self.0.wait();
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

/// A program running in a terminal, and what that terminal shows.
struct Terminal {
    program: Program,
    keyboard: File,
    parser: Arc<Mutex<vt100::Parser>>,
    closed: Arc<AtomicBool>,
}

const ROWS: u16 = 36;
const COLS: u16 = 110;

impl Terminal {
    fn open(mut command: Command) -> Self {
        let size = nix::pty::Winsize {
            ws_row: ROWS,
            ws_col: COLS,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let pty = nix::pty::openpty(&size, None).unwrap();
        let stdio = |fd: &OwnedFd| Stdio::from(fd.try_clone().unwrap());
        command
            .stdin(stdio(&pty.slave))
            .stdout(stdio(&pty.slave))
            .stderr(stdio(&pty.slave));
        let master = pty.master.as_raw_fd();
        // SAFETY: only calls that are allowed between fork and exec.
        unsafe {
            command.pre_exec(move || {
                libc::close(master);
                nix::unistd::setsid()?;
                // Makes it the terminal this process is in the foreground of.
                if libc::ioctl(0, libc::TIOCSCTTY as _, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let program = Program(command.spawn().unwrap());
        drop(pty.slave);
        let parser = Arc::new(Mutex::new(vt100::Parser::new(ROWS, COLS, 0)));
        let keyboard = File::from(pty.master);
        let mut output = keyboard.try_clone().unwrap();
        let screen = parser.clone();
        let closed = Arc::new(AtomicBool::new(false));
        let stop = closed.clone();
        std::thread::spawn(move || {
            let mut buf = [0; 4096];
            while let Ok(n @ 1..) = output.read(&mut buf) {
                screen.lock().unwrap().process(&buf[..n]);
                if stop.load(Ordering::Relaxed) {
                    break;
                }
            }
        });
        Self {
            program,
            keyboard,
            parser,
            closed,
        }
    }

    /// Close the window. Takes until the program next draws something.
    fn close(&mut self) {
        self.closed.store(true, Ordering::Relaxed);
        self.keyboard = File::open("/dev/null").unwrap();
    }

    fn screen(&self) -> String {
        self.parser.lock().unwrap().screen().contents()
    }

    fn press(&mut self, keys: &str) {
        self.keyboard.write_all(keys.as_bytes()).unwrap();
    }

    /// Wait for the screen to be as `wanted`, and return it.
    async fn until(&mut self, what: &str, wanted: impl Fn(&str) -> bool) -> String {
        let deadline = give_up_at();
        loop {
            let screen = self.screen();
            if wanted(&screen) {
                return screen;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "waited for {what}, but the screen shows:\n{screen}"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    async fn shows(&mut self, text: &str) -> String {
        self.until(text, |screen| screen.contains(text)).await
    }

    /// Wait for the program to end, and check that it cleaned up the terminal.
    async fn ends(&mut self) -> String {
        let deadline = give_up_at();
        while self.program.0.try_wait().unwrap().is_none() {
            assert!(
                std::time::Instant::now() < deadline,
                "still running:\n{}",
                self.screen()
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(self.program.0.wait().unwrap().success());
        let screen = self.shows("libre-cr: st").await;
        let parser = self.parser.lock().unwrap();
        assert!(!parser.screen().alternate_screen(), "left the full screen");
        assert!(!parser.screen().bracketed_paste());
        assert!(!parser.screen().hide_cursor(), "shows the cursor");
        screen
    }
}

fn alive(pid: i32) -> bool {
    kill(Pid::from_raw(pid), None).is_ok()
}

const ENTER: &str = "\r";
const TAB: &str = "\t";
const CTRL_C: &str = "\u{3}";
const BACKSPACE: &str = "\u{7f}";

#[tokio::test]
async fn the_first_start_leads_through_the_setup() {
    let home = Home::new();
    let mut t = Terminal::open(home.command(&["start"]));
    t.shows("▸ 1  Load the extension in your browser").await;
    t.shows("● Running").await;

    t.press(ENTER);
    let has_code = |s: &str| s.contains("▸ 2") && !s.contains("Pairing code  …");
    let screen = t.until("a pairing code", has_code).await;
    let after = |label: &str| {
        let line = screen.lines().find(|l| l.contains(label)).unwrap();
        line.split_whitespace().last().unwrap().to_string()
    };
    assert_eq!(
        after("Endpoint"),
        home.read(".config/libre-cr/endpoint").unwrap()
    );
    home.pair_firefox(&after("Pairing code")).await;

    t.shows("▸ 3  Choose a model").await;
    let model = json!({"provider": {
        "kind": "openai_compat", "model": "some-model", "endpoint": "http://127.0.0.1:9/v1",
    }});
    home.api("POST", "/v1/config", model).await;
    t.shows("▸ 4  Open a pull request").await;
    t.shows("Choose a model (some-model)").await;
    let pr = json!({"pr_url": "https://github.com/o/r/pull/1", "pr_data": {}});
    home.api("POST", "/v1/sessions", pr).await;
    t.shows("Everything is set up.").await;

    let daemon = home.pid("review").unwrap();
    t.press(CTRL_C);
    assert!(t.ends().await.contains("libre-cr: stopped."));
    assert!(!alive(daemon));
    assert_eq!((home.pid("review"), home.pid("supervisor")), (None, None));

    // The second time, there's nothing to set up.
    let mut t = Terminal::open(home.command(&["start"]));
    t.shows("● Running").await;
    t.shows("Browsers 1").await;
    assert!(!t.screen().contains("Load the extension"));
}

#[tokio::test]
async fn browsers_can_be_unpaired_from_their_tab() {
    let home = Home::new();
    let mut t = Terminal::open(home.command(&["start"]));
    t.shows("● Running").await;
    let code = home.api("POST", "/v1/pair/issue", json!({})).await;
    home.pair_firefox(code["code"].as_str().unwrap()).await;

    t.press("browsers\r");
    t.shows("Firefox on Linux").await;
    t.press(BACKSPACE);
    t.shows("Unpair Firefox on Linux?").await;
    t.press("n");
    t.until("the question to go", |s| !s.contains("Unpair Firefox"))
        .await;
    assert!(t.screen().contains("Firefox on Linux"), "nothing happened");
    t.press(BACKSPACE);
    t.shows("Unpair Firefox on Linux?").await;
    t.press("y");
    t.shows("No browser to show.").await;
    let left = home.api("GET", "/v1/browsers", json!({})).await;
    assert_eq!(left["browsers"], json!([]));
}

#[tokio::test]
async fn commands_run_in_the_view() {
    let home = Home::new();
    let mut t = Terminal::open(home.command(&["start"]));
    t.shows("● Running").await;
    t.press("pa");
    t.shows("pair  Generate a one-time pairing code").await;
    t.press(TAB);
    t.press(ENTER);
    t.shows("Pairing code: ").await;
    t.press("doctor\r");
    t.shows("libre-cr-code binary").await;
    t.press("nonsense\r");
    t.shows("unrecognized subcommand 'nonsense'").await;

    // A daemon that crashes is replaced, and counted.
    let daemon = home.pid("review").unwrap();
    kill(Pid::from_raw(daemon), Signal::SIGKILL).unwrap();
    t.shows("restarted once").await;

    let daemon = home.pid("review").unwrap();
    t.press("stop\r");
    t.shows("● Stopped").await;
    assert!(!alive(daemon));
    t.press("start\r");
    t.shows("● Running").await;
    let daemon = home.pid("review").unwrap();
    t.press("restart\r");
    t.until("another daemon", |s| {
        s.contains("● Running") && home.pid("review").is_some_and(|pid| pid != daemon)
    })
    .await;
    t.press("quit\r");
    t.ends().await;
    assert_eq!(home.pid("supervisor"), None);
}

#[tokio::test]
async fn a_second_view_leaves_the_daemon_to_the_first() {
    let home = Home::new();
    let mut first = Terminal::open(home.command(&["start"]));
    first.shows("● Running").await;
    let supervisor = home.pid("supervisor").unwrap();
    let daemon = home.pid("review").unwrap();

    let mut second = Terminal::open(home.command(&["start"]));
    second
        .shows(&format!("started by process {supervisor}"))
        .await;
    second.press("restart\r");
    second.shows("Restarted the daemon").await;
    second.shows("restarted once").await;
    assert_ne!(home.pid("review"), Some(daemon));
    assert_eq!(home.pid("supervisor"), Some(supervisor));
    second.press(CTRL_C);
    assert!(second.ends().await.contains("still running"));
    assert!(alive(home.pid("review").unwrap()));

    // Stopped from elsewhere, the first one ends cleanly too.
    let stop = home.command(&["stop"]).output().unwrap();
    assert!(stop.status.success());
    first.ends().await;
    assert_eq!(home.pid("review"), None);
}

#[tokio::test]
async fn closing_the_terminal_stops_the_daemon() {
    let home = Home::new();
    let mut t = Terminal::open(home.command(&["start"]));
    t.shows("● Running").await;
    let daemon = home.pid("review").unwrap();
    t.close();
    let deadline = give_up_at();
    while t.program.0.try_wait().unwrap().is_none() {
        assert!(std::time::Instant::now() < deadline, "still running");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!alive(daemon));
    assert_eq!((home.pid("review"), home.pid("supervisor")), (None, None));
}

/// Taking over the terminal from the background would suspend it.
#[tokio::test]
async fn in_the_background_there_is_no_view() {
    let home = Home::new();
    let libre_cr = home.command(&[]);
    let mut shell = Command::new("sh");
    // With job control, as in an interactive shell.
    shell.args(["-c", "set -m; \"$0\" start & wait"]);
    shell.arg(libre_cr.get_program());
    for (key, value) in libre_cr.get_envs() {
        match value {
            Some(value) => shell.env(key, value),
            None => shell.env_remove(key),
        };
    }
    let mut t = Terminal::open(shell);
    t.shows("Run `libre-cr pair` to pair").await;
    assert!(!t.parser.lock().unwrap().screen().alternate_screen());
    let stop = home.command(&["stop"]).output().unwrap();
    assert!(stop.status.success());
    assert!(t.program.0.wait().unwrap().success());
}

/// Service managers and scripts get plain text.
#[tokio::test]
async fn without_a_terminal_there_is_no_view() {
    let home = Home::new();
    let log = home.dir.path().join("out");
    let mut command = home.command(&["start"]);
    command.stdin(Stdio::null());
    command.stdout(File::create(&log).unwrap());
    let mut program = Program(command.spawn().unwrap());
    let out = || std::fs::read_to_string(Path::new(&log)).unwrap();
    let deadline = give_up_at();
    while !out().contains("Run `libre-cr pair`") {
        assert!(std::time::Instant::now() < deadline, "printed: {}", out());
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!out().contains('\u{1b}'));
    kill(Pid::from_raw(program.0.id() as i32), Signal::SIGTERM).unwrap();
    assert!(program.0.wait().unwrap().success());
}
