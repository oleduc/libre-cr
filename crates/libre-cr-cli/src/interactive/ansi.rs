//! Turns a line of terminal output into styled text.
//!
//! The daemons' logs and the CLI's own output carry color codes. Only those
//! are honored: anything else a line could do to a terminal is dropped, since
//! logs can quote text from a pull request.

use ratatui::style::{Color, Modifier, Style};
use ratatui::text::Span;

pub fn parse(line: &str) -> Vec<Span<'static>> {
    let mut spans = Vec::new();
    let mut text = String::new();
    let mut style = Style::new();
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\u{1b}' => match chars.next() {
                Some('[') => {
                    let mut params = String::new();
                    let end = loop {
                        match chars.next() {
                            Some(c) if ('\u{40}'..='\u{7e}').contains(&c) => break Some(c),
                            Some(c) => params.push(c),
                            None => break None,
                        }
                    };
                    if end == Some('m') {
                        if !text.is_empty() {
                            spans.push(Span::styled(std::mem::take(&mut text), style));
                        }
                        style = apply(style, &params);
                    }
                }
                // A command for the terminal's title, links and such, up to
                // BEL or ESC \.
                Some(']') => {
                    while let Some(c) = chars.next() {
                        if c == '\u{7}' {
                            break;
                        }
                        if c == '\u{1b}' {
                            chars.next_if_eq(&'\\');
                            break;
                        }
                    }
                }
                _ => {}
            },
            '\t' => text.push_str("    "),
            c if c.is_control() => {}
            c => text.push(c),
        }
    }
    if !text.is_empty() {
        spans.push(Span::styled(text, style));
    }
    spans
}

/// Apply the parameters of one `ESC [ … m`.
fn apply(mut style: Style, params: &str) -> Style {
    let mut codes = params.split(';').map(|p| p.parse::<u8>().unwrap_or(0));
    while let Some(code) = codes.next() {
        style = match code {
            0 => Style::new(),
            1 => style.add_modifier(Modifier::BOLD),
            2 => style.add_modifier(Modifier::DIM),
            3 => style.add_modifier(Modifier::ITALIC),
            4 => style.add_modifier(Modifier::UNDERLINED),
            22 => style.remove_modifier(Modifier::BOLD | Modifier::DIM),
            23 => style.remove_modifier(Modifier::ITALIC),
            24 => style.remove_modifier(Modifier::UNDERLINED),
            // The first 16 indexed colors are the terminal's own palette.
            30..=37 => style.fg(Color::Indexed(code - 30)),
            90..=97 => style.fg(Color::Indexed(code - 90 + 8)),
            39 => style.fg(Color::Reset),
            38 | 48 => {
                let color = match codes.next() {
                    Some(5) => codes.next().map(Color::Indexed),
                    Some(2) => match (codes.next(), codes.next(), codes.next()) {
                        (Some(r), Some(g), Some(b)) => Some(Color::Rgb(r, g, b)),
                        _ => None,
                    },
                    _ => None,
                };
                match color {
                    Some(color) if code == 38 => style.fg(color),
                    _ => style,
                }
            }
            _ => style,
        };
    }
    style
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(line: &str) -> String {
        parse(line).iter().map(|s| s.content.as_ref()).collect()
    }

    #[test]
    fn colors_become_styles() {
        let spans = parse("\u{1b}[32m INFO\u{1b}[0m ready");
        assert_eq!(
            spans,
            [
                Span::styled(" INFO", Style::new().fg(Color::Indexed(2))),
                Span::raw(" ready"),
            ]
        );
    }

    #[test]
    fn a_color_number_is_not_read_as_another_code() {
        // 38;5;1 is "color 1", not "color, blink, bold".
        assert_eq!(
            parse("\u{1b}[38;5;1mx"),
            [Span::styled("x", Style::new().fg(Color::Indexed(1)))]
        );
    }

    #[test]
    fn nothing_else_reaches_the_terminal() {
        assert_eq!(text("a\u{1b}[2J\u{1b}[1;1Hb"), "ab", "clear and move");
        assert_eq!(text("a\u{1b}]0;title\u{7}b"), "ab", "title");
        assert_eq!(text("a\u{1b}]8;;http://x\u{1b}\\b"), "ab", "link");
        assert_eq!(text("a\rb\u{8}c\u{7}"), "abc", "bare control characters");
        assert_eq!(text("cut \u{1b}[3"), "cut ", "an unfinished code");
    }
}
