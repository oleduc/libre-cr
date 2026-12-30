//! Names for the browsers that pair with the daemon.

/// A browser's name and system from its `User-Agent`, such as "Firefox on
/// macOS". Brave and others that present themselves as Chrome read as Chrome.
pub fn name(user_agent: &str) -> String {
    let has = |s: &str| user_agent.contains(s);
    // Most browsers also claim to be Chrome, and Chrome to be Safari.
    let browser = [
        ("Firefox/", "Firefox"),
        ("Edg/", "Edge"),
        ("OPR/", "Opera"),
        ("Vivaldi/", "Vivaldi"),
        ("Chrome/", "Chrome"),
    ]
    .into_iter()
    .find_map(|(mark, name)| has(mark).then_some(name))
    .unwrap_or("Browser");
    let system = [
        ("Mac OS X", "macOS"),
        ("Windows", "Windows"),
        ("CrOS", "ChromeOS"),
        ("Linux", "Linux"),
    ]
    .into_iter()
    .find_map(|(mark, name)| has(mark).then_some(name));
    match system {
        Some(system) => format!("{browser} on {system}"),
        None => browser.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_come_from_the_user_agent() {
        for (user_agent, expected) in [
            (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:150.0) Gecko/20100101 Firefox/150.0",
                "Firefox on macOS",
            ),
            (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
                "Chrome on Windows",
            ),
            (
                "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0",
                "Edge on Linux",
            ),
            ("curl/8.0", "Browser"),
        ] {
            assert_eq!(name(user_agent), expected);
        }
    }
}
