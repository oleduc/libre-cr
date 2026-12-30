//! Requests to the running review daemon, with the token it leaves for us.

use std::time::Duration;

use anyhow::{Context, Result};
use reqwest::{Method, StatusCode};
use serde::de::DeserializeOwned;

use crate::{config, paths};

/// Long enough for a busy daemon, short enough to wait for.
const TIMEOUT: Duration = Duration::from_secs(10);

pub struct Daemon {
    pub endpoint: String,
    token: String,
    client: reqwest::Client,
}

/// The daemon answered, but not with success.
#[derive(Debug)]
pub struct Refused {
    pub status: StatusCode,
    body: String,
}

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "daemon returned {}: {}", self.status, self.body)
    }
}

impl std::error::Error for Refused {}

impl Daemon {
    /// The daemon that last wrote down where it is. It may have stopped since.
    pub fn find() -> Result<Self> {
        let endpoint = config::read_endpoint()?.with_context(|| {
            format!(
                "no daemon endpoint at {}. Run `libre-cr start` first.",
                paths::endpoint_file().display()
            )
        })?;
        let token = config::read_token()?.with_context(|| {
            format!(
                "no daemon token at {}. Run `libre-cr start` first.",
                paths::token_file().display()
            )
        })?;
        Ok(Self {
            endpoint,
            token,
            client: reqwest::Client::builder().timeout(TIMEOUT).build()?,
        })
    }

    pub async fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        Ok(self.send(Method::GET, path, None).await?.json().await?)
    }

    pub async fn post<T: DeserializeOwned>(
        &self,
        path: &str,
        body: &serde_json::Value,
    ) -> Result<T> {
        Ok(self
            .send(Method::POST, path, Some(body))
            .await?
            .json()
            .await?)
    }

    pub async fn delete(&self, path: &str) -> Result<()> {
        self.send(Method::DELETE, path, None).await?;
        Ok(())
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<&serde_json::Value>,
    ) -> Result<reqwest::Response> {
        let url = format!("{}{path}", self.endpoint.trim_end_matches('/'));
        let mut request = self.client.request(method, &url).bearer_auth(&self.token);
        if let Some(body) = body {
            request = request.json(body);
        }
        let resp = request
            .send()
            .await
            .with_context(|| format!("contact daemon at {url}"))?;
        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(Refused { status, body }.into());
        }
        Ok(resp)
    }
}
