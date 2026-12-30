//! `libre-cr pair` — ask the running review daemon to mint a one-time
//! pairing code and print it.
//!
//! See `specs/04-review-daemon.md` § Pairing flow. Generating the code
//! locally is meaningless — the extension redeems against the *running*
//! daemon's `PairingStore`, which lives in-process. We POST to
//! `/v1/pair/issue` so the code lands where it can actually be redeemed.

use anyhow::Result;
use libre_cr_common::http_api::PairIssueResponse;

use crate::daemon::Daemon;

/// A one-time code, and where to enter it.
#[derive(Debug, Clone)]
pub struct PairingCode {
    pub endpoint: String,
    pub code: String,
    pub expires_at_epoch_ms: i64,
}

pub async fn run() -> Result<()> {
    let PairingCode { endpoint, code, .. } = issue().await?;
    println!("Endpoint:     {endpoint}");
    println!("Pairing code: {code}");
    println!();
    println!("Enter both in the settings of the Libre CR browser extension.");
    println!("The code works once, for the next 15 minutes, on this computer.");
    Ok(())
}

/// Get a pairing code from the running daemon.
pub async fn issue() -> Result<PairingCode> {
    let daemon = Daemon::find()?;
    // Ask for the daemon's maximum (15 min): loading an extension and filling
    // the form routinely took longer than the 5-minute default.
    let body = serde_json::json!({ "ttl_seconds": 900 });
    let issued: PairIssueResponse = daemon.post("/v1/pair/issue", &body).await?;
    Ok(PairingCode {
        endpoint: daemon.endpoint,
        code: issued.code,
        expires_at_epoch_ms: issued.expires_at_epoch_ms,
    })
}
