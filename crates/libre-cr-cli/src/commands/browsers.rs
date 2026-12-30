//! `libre-cr browsers` and `libre-cr unpair` — the browsers that paired with
//! the daemon, and shutting one out.

use anyhow::Result;
use chrono::{DateTime, Local, Utc};
use libre_cr_common::http_api::{BrowsersResponse, PairedBrowser};
use reqwest::StatusCode;

use crate::daemon::{Daemon, Refused};

pub async fn list() -> Result<()> {
    let browsers = fetch().await?;
    if browsers.is_empty() {
        println!("No browser to show. One that paired with an older version appears here the");
        println!("next time you use it: reload a pull request in it.");
        println!("To pair another, run `libre-cr pair`.");
        return Ok(());
    }
    let width = browsers.iter().map(|b| b.name.len()).max().unwrap_or(0);
    println!(
        "{:>4}  {:width$}  {:12}  Last active",
        "No.", "Browser", "Paired"
    );
    for b in &browsers {
        println!(
            "{:>4}  {:width$}  {:12}  {}",
            b.id,
            b.name,
            paired(b),
            last_active(b)
        );
    }
    println!();
    println!("`libre-cr unpair <No.>` shuts one out.");
    Ok(())
}

pub async fn unpair(id: i64) -> Result<()> {
    let browsers = fetch().await?;
    let name = browsers
        .iter()
        .find(|b| b.id == id)
        .map(|b| b.name.as_str());
    remove(id).await?;
    println!("Unpaired {}.", name.unwrap_or("the browser"));
    Ok(())
}

pub async fn fetch() -> Result<Vec<PairedBrowser>> {
    let resp: BrowsersResponse = Daemon::find()?.get("/v1/browsers").await.map_err(|e| {
        explain(
            e,
            "this daemon is older and doesn't list browsers; restart it",
        )
    })?;
    Ok(resp.browsers)
}

pub async fn remove(id: i64) -> Result<()> {
    Daemon::find()?
        .delete(&format!("/v1/browsers/{id}"))
        .await
        .map_err(|e| explain(e, &format!("no paired browser has the number {id}")))
}

/// Say what a 404 means here.
fn explain(e: anyhow::Error, not_found: &str) -> anyhow::Error {
    match e.downcast_ref::<Refused>() {
        Some(refused) if refused.status == StatusCode::NOT_FOUND => {
            anyhow::anyhow!("{not_found}")
        }
        _ => e,
    }
}

pub fn paired(browser: &PairedBrowser) -> String {
    match browser.paired_at.and_then(DateTime::from_timestamp_millis) {
        Some(at) => at.with_timezone(&Local).format("%b %e %Y").to_string(),
        None => "earlier".into(),
    }
}

pub fn last_active(browser: &PairedBrowser) -> String {
    let minutes = (Utc::now().timestamp_millis() - browser.last_active_at) / 60_000;
    match minutes {
        // The daemon keeps this to the minute.
        ..=1 => "just now".into(),
        2..=59 => format!("{minutes} min ago"),
        60..=1439 => format!("{} h ago", minutes / 60),
        1440..=2879 => "yesterday".into(),
        _ => format!("{} days ago", minutes / 1440),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn last_active_is_rounded_down() {
        let ago = |minutes: i64| {
            last_active(&PairedBrowser {
                id: 1,
                name: "Firefox".into(),
                paired_at: None,
                last_active_at: Utc::now().timestamp_millis() - minutes * 60_000,
            })
        };
        assert_eq!(ago(0), "just now");
        assert_eq!(ago(59), "59 min ago");
        assert_eq!(ago(119), "1 h ago");
        assert_eq!(ago(1441), "yesterday");
        assert_eq!(ago(3 * 1440), "3 days ago");
    }
}
