//! One answer to "where is the user's home?" for every binary.
//!
//! The wrapper and both daemons find each other through files under
//! `~/.config/libre-cr`, so they have to agree on `~`.

use std::path::PathBuf;

/// `$HOME` when set, otherwise the platform's home directory.
///
/// `dirs::home_dir()` alone ignores `$HOME` on Windows.
pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
}

/// Expand a leading `~` using [`home_dir`].
pub fn expand_tilde(path: &str) -> PathBuf {
    let home = || home_dir().map(|h| h.to_string_lossy().into_owned());
    PathBuf::from(shellexpand::tilde_with_context(path, home).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_only_a_leading_tilde() {
        let home = home_dir().unwrap();
        assert_eq!(expand_tilde("~/a/b"), home.join("a/b"));
        assert_eq!(expand_tilde("/x/~/y"), PathBuf::from("/x/~/y"));
    }
}
