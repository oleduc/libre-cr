//! The chat protocol end to end: what a client gets back for a message, and
//! what the model gets to see of the conversation.

mod common;

use std::sync::Arc;
use std::time::Duration;

use futures::stream::BoxStream;
use futures::{SinkExt, StreamExt};
use libre_cr_common::chat::{ChatMessage, ChatRole, MessagePart, MessageStatus};
use libre_cr_common::ws_frames::ServerFrame;
use libre_cr_review::provider::{
    ContentBlock, Message as ModelMessage, Provider, Role, StreamEvent, ToolSchema,
};
use serde_json::{json, Value};
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::Message;

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Answers each request with the next scripted reply, and keeps what it was
/// sent. A reply without `Done` leaves the answer hanging.
struct ScriptedModel {
    replies: Mutex<std::collections::VecDeque<Vec<StreamEvent>>>,
    seen: Mutex<Vec<Vec<ModelMessage>>>,
}

impl ScriptedModel {
    fn new(replies: Vec<Vec<StreamEvent>>) -> Arc<Self> {
        Arc::new(Self {
            replies: Mutex::new(replies.into()),
            seen: Mutex::new(Vec::new()),
        })
    }
    async fn last_request(&self) -> Vec<ModelMessage> {
        self.seen.lock().await.last().unwrap().clone()
    }
}

#[async_trait::async_trait]
impl Provider for ScriptedModel {
    fn id(&self) -> &str {
        "scripted"
    }
    async fn stream(
        &self,
        messages: &[ModelMessage],
        _tools: &[ToolSchema],
    ) -> libre_cr_review::error::Result<
        BoxStream<'static, libre_cr_review::error::Result<StreamEvent>>,
    > {
        self.seen.lock().await.push(messages.to_vec());
        let reply = self.replies.lock().await.pop_front().unwrap_or_default();
        let hangs = !matches!(reply.last(), Some(StreamEvent::Done { .. }));
        let events = futures::stream::iter(reply.into_iter().map(Ok));
        Ok(if hangs {
            events.chain(futures::stream::pending()).boxed()
        } else {
            events.boxed()
        })
    }
    async fn validate(&self) -> libre_cr_review::error::Result<()> {
        Ok(())
    }
}

fn text(t: &str) -> StreamEvent {
    StreamEvent::TextDelta { text: t.into() }
}

fn grep(pattern: &str) -> StreamEvent {
    StreamEvent::ToolUse {
        id: format!("call_{pattern}"),
        name: "grep".into(),
        input: json!({ "pattern": pattern }),
    }
}

fn done() -> StreamEvent {
    StreamEvent::Done {
        input_tokens: 10,
        output_tokens: 1,
        stop_reason: "end_turn".into(),
    }
}

async fn session(h: &common::Harness) -> String {
    let body: Value = reqwest::Client::new()
        .post(format!("http://{}/v1/sessions", h.addr))
        .bearer_auth(&h.token)
        .json(&json!({"pr_url":"https://github.com/foo/bar/pull/7","pr_data":{}}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    body["session_id"].as_str().unwrap().to_string()
}

async fn history(h: &common::Harness, sid: &str) -> Vec<ChatMessage> {
    let body: Value = reqwest::Client::new()
        .get(format!("http://{}/v1/sessions/{sid}", h.addr))
        .bearer_auth(&h.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    serde_json::from_value(body["messages"].clone()).unwrap()
}

async fn connect(h: &common::Harness, sid: &str, token: &str) -> Ws {
    let mut req = format!("ws://{}/v1/sessions/{sid}/chat", h.addr)
        .into_client_request()
        .unwrap();
    req.headers_mut().insert(
        "authorization",
        HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
    );
    let (ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    ws
}

async fn send(h: &common::Harness, sid: &str, frame: Value) -> Ws {
    let mut ws = connect(h, sid, &h.token).await;
    ws.send(Message::text(frame.to_string())).await.unwrap();
    ws
}

async fn next_frame(ws: &mut Ws) -> ServerFrame {
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(10), ws.next())
            .await
            .expect("timed out waiting for a frame")
            .expect("closed without a final frame")
            .unwrap();
        if let Message::Text(s) = msg {
            return serde_json::from_str(&s).unwrap();
        }
    }
}

/// Read on until the answer is over.
async fn final_message(ws: &mut Ws) -> ChatMessage {
    loop {
        match next_frame(ws).await {
            ServerFrame::MessageDone { message } => return message,
            ServerFrame::Error { message, .. } => panic!("error frame: {message}"),
            _ => {}
        }
    }
}

fn plain(t: &str) -> Value {
    json!({"type":"message","parts":[{"type":"text","text":t}]})
}

fn about_line(t: &str, line: u32, code: &str) -> Value {
    json!({"type":"message","parts":[
        {"type":"context","selection":{"kind":"line","file":"src/a.rs","line":line,"text":code}},
        {"type":"text","text":t},
    ]})
}

fn words(m: &ChatMessage) -> String {
    m.parts
        .iter()
        .filter_map(|p| match p {
            MessagePart::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn the_final_message_is_the_one_the_history_returns() {
    let model = ScriptedModel::new(vec![
        vec![text("Looking."), grep("x"), done()],
        vec![text("Found."), done()],
    ]);
    let h = common::start_server_with_provider(model).await;
    let sid = session(&h).await;

    let mut ws = send(&h, &sid, about_line("why?", 3, "let x = 1;")).await;
    let ServerFrame::MessageStart {
        user_message_id,
        message_id,
    } = next_frame(&mut ws).await
    else {
        panic!("the first frame must be message_start");
    };
    let answer = final_message(&mut ws).await;
    assert_eq!(answer.status, MessageStatus::Complete);
    assert_eq!(answer.usage.as_ref().unwrap().input_tokens, 20);
    let kinds: Vec<_> = answer
        .parts
        .iter()
        .map(|p| match p {
            MessagePart::Text { text } => text.as_str(),
            MessagePart::Tool(t) => t.name.as_str(),
            MessagePart::Context { .. } => "context",
        })
        .collect();
    assert_eq!(kinds, ["Looking.", "grep", "Found."]);

    let stored = history(&h, &sid).await;
    assert_eq!(stored.len(), 2);
    assert_eq!(stored[0].id, user_message_id);
    assert_eq!(stored[0].role, ChatRole::User);
    assert!(
        matches!(&stored[0].parts[0], MessagePart::Context { selection } if selection.file() == "src/a.rs"),
        "the message keeps what it was about: {:?}",
        stored[0].parts
    );
    assert_eq!(stored[1].id, message_id);
    assert_eq!(stored[1], answer);
}

#[tokio::test]
async fn stop_returns_the_partial_answer_and_the_next_message_is_taken_at_once() {
    let model = ScriptedModel::new(vec![
        vec![text("Let me check. "), grep("x"), done()],
        vec![text("So far I see")], // hangs
        vec![text("Yes."), done()],
    ]);
    let h = common::start_server_with_provider(model.clone()).await;
    let sid = session(&h).await;

    let mut ws = send(&h, &sid, plain("explain")).await;
    loop {
        if matches!(next_frame(&mut ws).await, ServerFrame::TextDelta { text } if text == "So far I see")
        {
            break;
        }
    }
    ws.send(Message::text(json!({"type":"stop"}).to_string()))
        .await
        .unwrap();
    let stopped = final_message(&mut ws).await;
    assert_eq!(stopped.status, MessageStatus::Stopped);
    assert_eq!(words(&stopped), "Let me check. So far I see");
    assert!(
        stopped
            .parts
            .iter()
            .any(|p| matches!(p, MessagePart::Tool(t) if t.name == "grep")),
        "finished tool calls are kept"
    );
    assert_eq!(
        stopped.usage.unwrap().input_tokens,
        10,
        "the finished round is counted"
    );

    // No wait here on purpose: the first connection may still be closing.
    let mut ws = send(&h, &sid, plain("go on")).await;
    assert_eq!(words(&final_message(&mut ws).await), "Yes.");

    // The model knows what it had said, and that it was cut off.
    let request = model.last_request().await;
    let said: String = request
        .iter()
        .filter(|m| m.role == Role::Assistant)
        .flat_map(|m| &m.content)
        .filter_map(|b| match b {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(
        said,
        "Let me check. So far I see[The reviewer stopped this answer here.]"
    );
}

#[tokio::test]
async fn the_model_gets_earlier_messages_with_their_context_and_tool_results() {
    let model = ScriptedModel::new(vec![
        vec![text("Looking."), grep("x"), done()],
        vec![text("It is a flag."), done()],
        vec![text("Same reason."), done()],
    ]);
    let h = common::start_server_with_provider(model.clone()).await;
    let sid = session(&h).await;
    let mut ws = send(&h, &sid, about_line("what is this?", 3, "let x = 1;")).await;
    final_message(&mut ws).await;
    // A note is the reviewer's own and never reaches the model.
    h.store
        .create_note(
            &sid,
            "PRIVATE",
            libre_cr_review::storage::Severity::Info,
            None,
        )
        .await
        .unwrap();
    let mut ws = send(&h, &sid, about_line("and this?", 9, "let y = 2;")).await;
    final_message(&mut ws).await;

    let request = model.last_request().await;
    let roles: Vec<_> = request.iter().map(|m| m.role).collect();
    assert_eq!(
        roles,
        [
            Role::System,
            Role::User,
            Role::Assistant,
            Role::User,
            Role::Assistant,
            Role::User
        ]
    );
    let text_of = |m: &ModelMessage| match m.content.last().unwrap() {
        ContentBlock::Text { text } => text.clone(),
        other => panic!("expected text, got {other:?}"),
    };
    assert!(text_of(&request[1]).contains("line 3 in src/a.rs"));
    assert!(text_of(&request[1]).contains("let x = 1;"));
    assert!(text_of(&request[5]).contains("line 9 in src/a.rs"));
    let ContentBlock::ToolUse { id, name, input } = &request[2].content[1] else {
        panic!("the call must be a real tool call: {:?}", request[2]);
    };
    assert_eq!((name.as_str(), &input["pattern"]), ("grep", &json!("x")));
    assert!(matches!(
        &request[3].content[0],
        ContentBlock::ToolResult { tool_use_id, is_error: false, .. } if tool_use_id == id
    ));
    assert_eq!(text_of(&request[4]), "It is a flag.");
    assert!(!format!("{request:?}").contains("PRIVATE"));
}

#[tokio::test]
async fn a_failed_answer_ends_with_a_message_that_says_why() {
    let model = ScriptedModel::new(vec![vec![
        text("I thi"),
        StreamEvent::Error {
            message: "provider exploded".into(),
        },
        done(),
    ]]);
    let h = common::start_server_with_provider(model).await;
    let sid = session(&h).await;
    let mut ws = send(&h, &sid, plain("why?")).await;
    let failed = final_message(&mut ws).await;
    assert_eq!(failed.status, MessageStatus::Error);
    assert!(failed.error.as_deref().unwrap().contains("exploded"));
    assert_eq!(words(&failed), "I thi", "the error is not part of the text");
    assert_eq!(history(&h, &sid).await[1], failed);
}

#[tokio::test]
async fn a_message_the_daemon_cannot_use_is_refused_and_not_stored() {
    let h = common::start_server_with_provider(ScriptedModel::new(vec![])).await;
    let sid = session(&h).await;
    for frame in [
        json!({"question": "the old protocol"}),
        json!({"type": "stop"}),
        plain("   "),
    ] {
        let mut ws = send(&h, &sid, frame.clone()).await;
        assert!(
            matches!(next_frame(&mut ws).await, ServerFrame::Error { .. }),
            "{frame} must be refused"
        );
        // The slot is free again once the server has closed.
        while let Some(Ok(_)) = ws.next().await {}
    }
    assert!(history(&h, &sid).await.is_empty());
}

/// Connecting early must not keep access past being unpaired.
#[tokio::test]
async fn a_browser_unpaired_before_it_sends_gets_no_answer() {
    let h = common::start_server_default().await;
    let sid = session(&h).await;
    let c = reqwest::Client::new();
    let url = |path: &str| format!("http://{}{path}", h.addr);
    let paired: Value = c
        .post(url("/v1/pair"))
        .json(&json!({"code": h.pairing.issue().await}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let own = paired["token"].as_str().unwrap();
    // One that paired before browsers had their own, and shows up when used.
    let as_old = c
        .get(url("/v1/sessions"))
        .header("user-agent", "Mozilla/5.0");
    as_old.bearer_auth(&h.token).send().await.unwrap();

    for token in [own, &h.token] {
        let mut ws = connect(&h, &sid, token).await;
        let listed: Value = c
            .get(url("/v1/browsers"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let shared = token == h.token;
        let browsers = listed["browsers"].as_array().unwrap();
        let me = browsers.iter().find(|b| b["paired_at"].is_null() == shared);
        let id = &me.unwrap()["id"];
        let unpair = c.delete(url(&format!("/v1/browsers/{id}")));
        assert_eq!(
            unpair.bearer_auth(token).send().await.unwrap().status(),
            204
        );

        ws.send(Message::text(plain("still there?").to_string()))
            .await
            .unwrap();
        let frame = next_frame(&mut ws).await;
        assert!(matches!(frame, ServerFrame::Error { .. }), "{frame:?}");
    }
    assert!(h.store.list_turns(&sid).await.unwrap().is_empty());
}
