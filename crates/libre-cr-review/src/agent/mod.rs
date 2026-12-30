//! Agent loop and `FrameSink`. See `specs/04-review-daemon.md` § Agent Loop.

mod history;
mod loop_;
mod sink;

pub use loop_::{run_turn, TurnContext, TurnInput, TurnResult};
pub use sink::{FrameSink, RecordingSink};
