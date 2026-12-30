//! The scrollable text of the Log tab: the daemons' logs, and what typed
//! commands print.

use std::collections::VecDeque;

use chrono::{DateTime, Local, NaiveDate, Utc};
use ratatui::style::{Color, Style, Stylize};
use ratatui::text::{Line, Span};
use unicode_width::UnicodeWidthChar;

use super::ansi;

/// Plenty to scroll through, and little to keep.
const MAX_ENTRIES: usize = 5_000;

/// Where a log line comes from. The order is that of [`super::log_files`].
const SOURCES: [(&str, Color); 3] = [
    ("review", Color::Cyan),
    ("start", Color::Magenta),
    ("code", Color::Blue),
];

/// A line of a log file, taken apart.
#[derive(Debug, Clone)]
pub struct LogLine {
    source: usize,
    pub at: Option<DateTime<Utc>>,
    text: Vec<Span<'static>>,
}

impl LogLine {
    pub fn parse(source: usize, line: &str) -> Self {
        let mut text = ansi::parse(line);
        let plain: String = text.iter().map(|s| s.content.as_ref()).collect();
        let stamp = plain.split(' ').next().unwrap_or("");
        let at = DateTime::parse_from_rfc3339(stamp).ok().map(|t| t.to_utc());
        if at.is_some() {
            // It gets shown in a column of its own. ASCII, so bytes will do.
            drop_start(&mut text, stamp.len());
        }
        if let Some(first) = text.first_mut() {
            first.content = first.content.trim_start().to_string().into();
        }
        Self { source, at, text }
    }
}

fn drop_start(spans: &mut Vec<Span<'static>>, mut bytes: usize) {
    while let Some(first) = spans.first_mut() {
        if first.content.len() > bytes {
            first.content = first.content[bytes..].to_string().into();
            if first.content.trim().is_empty() {
                spans.remove(0);
            }
            return;
        }
        bytes -= first.content.len();
        spans.remove(0);
    }
}

struct Entry {
    /// Stays in a column of its own when the text wraps.
    margin: Vec<Span<'static>>,
    text: Vec<Span<'static>>,
}

#[derive(Default)]
pub struct Log {
    entries: VecDeque<Entry>,
    /// Rows hidden below the screen. 0 follows the log.
    scrolled: usize,
    /// Of the last drawing, to keep the place when lines are added.
    width: u16,
    height: u16,
    date: Option<NaiveDate>,
}

impl Log {
    fn push(&mut self, entry: Entry) {
        if self.scrolled > 0 {
            self.scrolled += entry.rows(self.width).len();
        }
        self.entries.push_back(entry);
        if self.entries.len() > MAX_ENTRIES {
            self.entries.pop_front();
        }
    }

    pub fn log_line(&mut self, line: LogLine) {
        let time = match line.at.map(|at| at.with_timezone(&Local)) {
            Some(at) => {
                if self.date.replace(at.date_naive()) != Some(at.date_naive()) {
                    self.push(Entry {
                        margin: vec![],
                        text: vec![at.format("── %A, %B %-d ──").to_string().dark_gray()],
                    });
                }
                at.format("%H:%M:%S").to_string()
            }
            None => " ".repeat(8),
        };
        let (source, color) = SOURCES[line.source];
        self.push(Entry {
            margin: vec![
                time.dark_gray(),
                Span::styled(format!(" {source:<6} "), Style::new().fg(color)),
            ],
            text: line.text,
        });
    }

    /// A command as typed.
    pub fn command(&mut self, line: &str) {
        self.push(Entry {
            margin: vec!["› ".cyan().bold()],
            text: vec![Span::from(line.trim().to_string()).bold()],
        });
    }

    /// What a command prints. Keeps its colors and blank lines.
    pub fn output(&mut self, text: &str) {
        for line in text.trim_end().split('\n') {
            self.push(Entry {
                margin: vec!["  ".into()],
                text: ansi::parse(line),
            });
        }
    }

    /// Something the view itself has to say.
    pub fn note(&mut self, text: &str) {
        self.marked("• ".cyan(), text);
    }

    pub fn error(&mut self, text: &str) {
        self.marked("✗ ".red().bold(), text);
    }

    fn marked(&mut self, mark: Span<'static>, text: &str) {
        for (i, line) in text.lines().enumerate() {
            self.push(Entry {
                margin: vec![if i == 0 { mark.clone() } else { "  ".into() }],
                text: ansi::parse(line),
            });
        }
    }

    pub fn clear(&mut self) {
        // Keeps the date, or it would be repeated.
        self.entries.clear();
        self.scrolled = 0;
    }

    /// Rows below the screen.
    pub fn scrolled(&self) -> usize {
        self.scrolled
    }

    /// Scroll by rows, up when positive.
    pub fn scroll(&mut self, rows: isize) {
        self.scrolled = self.scrolled.saturating_add_signed(rows);
    }

    pub fn scroll_pages(&mut self, pages: isize) {
        self.scroll(pages * (self.height.saturating_sub(2).max(1) as isize));
    }

    pub fn follow(&mut self) {
        self.scrolled = 0;
    }

    /// The rows to show in an area of this size.
    pub fn rows(&mut self, width: u16, height: u16) -> Vec<Line<'static>> {
        (self.width, self.height) = (width, height);
        let height = usize::from(height);
        let wanted = self.scrolled.saturating_add(height);
        // From the last row up.
        let mut rows = Vec::new();
        for entry in self.entries.iter().rev() {
            if rows.len() >= wanted {
                break;
            }
            rows.extend(entry.rows(width).into_iter().rev());
        }
        // Scrolled past the first row: stop there.
        self.scrolled = self.scrolled.min(rows.len().saturating_sub(height));
        let mut rows: Vec<_> = rows.into_iter().skip(self.scrolled).take(height).collect();
        rows.reverse();
        rows
    }
}

impl Entry {
    fn rows(&self, width: u16) -> Vec<Line<'static>> {
        wrap(&self.margin, &self.text, width)
    }
}

/// Wrap `text` to rows of `width` columns, between words where it can. The
/// margin takes up the start of the first row, and stays blank on the others.
pub fn wrap(margin: &[Span<'static>], text: &[Span<'static>], width: u16) -> Vec<Line<'static>> {
    let indent: usize = margin.iter().map(Span::width).sum();
    let room = usize::from(width).saturating_sub(indent).max(1);
    let chars: Vec<(char, Style)> = text
        .iter()
        .flat_map(|span| span.content.chars().map(|c| (c, span.style)))
        .collect();
    let mut rows = Vec::new();
    let mut rest = &chars[..];
    loop {
        let mut used = 0;
        let fits = rest
            .iter()
            .take_while(|(c, _)| {
                used += c.width().unwrap_or(0);
                used <= room
            })
            .count();
        let mut end = fits.max(1).min(rest.len());
        if end < rest.len() {
            // Not for a long path or URL, which would leave the row almost empty.
            let space = rest[..=end].iter().rposition(|(c, _)| *c == ' ');
            end = space.filter(|at| at * 2 > end).unwrap_or(end);
        }
        let (row, more) = rest.split_at(end);
        let start = match rows.len() {
            0 => margin.to_vec(),
            _ => vec![Span::from(" ".repeat(indent))],
        };
        rows.push(Line::from_iter(start.into_iter().chain(spans(row))));
        rest = more;
        if rest.is_empty() {
            return rows;
        }
        if let [(' ', _), after @ ..] = rest {
            rest = after;
        }
    }
}

fn spans(chars: &[(char, Style)]) -> impl Iterator<Item = Span<'static>> + '_ {
    chars.chunk_by(|a, b| a.1 == b.1).map(|same| {
        let text: String = same.iter().map(|(c, _)| c).collect();
        Span::styled(text, same[0].1)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(rows: Vec<Line>) -> Vec<String> {
        rows.iter().map(|r| r.to_string()).collect()
    }

    fn with_output(lines: std::ops::Range<usize>) -> Log {
        let mut log = Log::default();
        for i in lines {
            log.output(&format!("line {i}"));
        }
        log
    }

    #[test]
    fn a_log_line_is_split_into_columns() {
        let mut log = Log::default();
        log.log_line(LogLine::parse(
            0,
            "\u{1b}[2m2026-12-30T20:08:57.247320Z\u{1b}[0m \u{1b}[32m INFO\u{1b}[0m listening",
        ));
        let rows = text(log.rows(60, 9));
        assert_eq!(rows.len(), 2, "{rows:?}");
        // Another day in some time zones.
        let at: DateTime<Utc> = "2026-12-30T20:08:57Z".parse().unwrap();
        let day = at.with_timezone(&Local).format("%B %-d").to_string();
        assert!(rows[0].contains(&day), "{rows:?}");
        assert!(rows[1].ends_with(" review INFO listening"), "{rows:?}");
        assert!(!rows[1].contains("2026"), "{rows:?}");
    }

    #[test]
    fn a_line_without_a_time_is_kept_whole() {
        let mut log = Log::default();
        log.log_line(LogLine::parse(2, "thread 'main' panicked at é.rs"));
        assert_eq!(
            text(log.rows(60, 9)),
            ["         code   thread 'main' panicked at é.rs"]
        );
    }

    #[test]
    fn output_keeps_its_blank_lines() {
        let mut log = Log::default();
        for line in ["a", "", "b"] {
            log.output(line);
        }
        assert_eq!(text(log.rows(9, 9)), ["  a", "  ", "  b"]);
    }

    #[test]
    fn long_lines_wrap_beside_their_margin() {
        let mut log = Log::default();
        log.output("abcdefg日本");
        assert_eq!(text(log.rows(6, 9)), ["  abcd", "  efg", "  日本"]);
        log.rows(0, 0);
    }

    #[test]
    fn text_wraps_between_words_and_paths_do_not() {
        let mut log = Log::default();
        log.output("one two three");
        assert_eq!(text(log.rows(10, 9)), ["  one two", "  three"]);
        log.clear();
        log.output("a /very/long/dir");
        assert_eq!(text(log.rows(10, 9)), ["  a /very/", "  long/dir"]);
    }

    #[test]
    fn scrolling_stops_at_both_ends() {
        let mut log = with_output(0..10);
        assert_eq!(text(log.rows(20, 3)), ["  line 7", "  line 8", "  line 9"]);
        log.scroll(2);
        assert_eq!(text(log.rows(20, 3)), ["  line 5", "  line 6", "  line 7"]);
        log.scroll(1000);
        assert_eq!(text(log.rows(20, 3)), ["  line 0", "  line 1", "  line 2"]);
        log.scroll(-1000);
        assert_eq!(log.scrolled(), 0);
    }

    #[test]
    fn new_lines_do_not_move_what_is_being_read() {
        let mut log = with_output(0..10);
        log.rows(20, 3);
        log.scroll(4);
        let before = text(log.rows(20, 3));
        log.output("more\nand more");
        assert_eq!(text(log.rows(20, 3)), before);
    }
}
