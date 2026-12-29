//! `FrameSink`: streams WS / MCP frames to the caller during a turn.

use std::sync::Arc;

use async_trait::async_trait;
use libre_cr_common::chat::{tool_preview, ChatMessage};
use libre_cr_common::ws_frames::ServerFrame;
use tokio::sync::Mutex;

use crate::chat::tool_status;
use crate::error::Result;
use crate::tools::ToolOutcome;

#[async_trait]
pub trait FrameSink: Send + Sync {
    async fn send(&self, frame: ServerFrame) -> Result<()>;

    async fn text_delta(&self, text: &str) -> Result<()> {
        self.send(ServerFrame::TextDelta {
            text: text.to_string(),
        })
        .await
    }

    async fn tool_call(&self, call_id: &str, name: &str, input: serde_json::Value) -> Result<()> {
        self.send(ServerFrame::ToolCall {
            call_id: call_id.to_string(),
            name: name.to_string(),
            input,
        })
        .await
    }

    async fn message_start(&self, user_message_id: &str, message_id: &str) -> Result<()> {
        self.send(ServerFrame::MessageStart {
            user_message_id: user_message_id.to_string(),
            message_id: message_id.to_string(),
        })
        .await
    }

    async fn tool_result(
        &self,
        call_id: &str,
        outcome: &ToolOutcome,
        truncated_from: Option<u64>,
    ) -> Result<()> {
        let (preview, result_chars) = tool_preview(&outcome.value);
        self.send(ServerFrame::ToolResult {
            call_id: call_id.to_string(),
            status: tool_status(outcome.ok),
            preview,
            result_chars,
            truncated_from,
            duration_ms: outcome.duration_ms,
        })
        .await
    }

    async fn message_done(&self, message: ChatMessage) -> Result<()> {
        self.send(ServerFrame::MessageDone { message }).await
    }

    async fn error(&self, message: &str, recoverable: bool) -> Result<()> {
        self.send(ServerFrame::Error {
            message: message.to_string(),
            recoverable,
        })
        .await
    }
}

/// Test-only sink that records frames in memory.
#[derive(Default, Clone)]
pub struct RecordingSink {
    pub frames: Arc<Mutex<Vec<ServerFrame>>>,
}

impl RecordingSink {
    pub fn new() -> Self {
        Self::default()
    }
    pub async fn snapshot(&self) -> Vec<ServerFrame> {
        self.frames.lock().await.clone()
    }
}

#[async_trait]
impl FrameSink for RecordingSink {
    async fn send(&self, frame: ServerFrame) -> Result<()> {
        self.frames.lock().await.push(frame);
        Ok(())
    }
}
