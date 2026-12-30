# Using Libre CR

This page walks through a review session from opening the PR to pasting the finished review into GitHub.

## Open a PR

Navigate to any GitHub pull request. The content script detects the PR page and shows a round **CR** button at the bottom right. Clicking it opens the panel: a chat about this PR, in a window you can drag and resize. It follows GitHub's light or dark theme, unless you pick Light or Dark under *Appearance* in the [settings](configuration.md#the-settings-page). Closing it only hides it; an answer in progress goes on.

The panel icon in the title bar (**Dock to the right**) docks it: a full-height column on the right, with GitHub's page taking the rest of the window. Drag the column's left edge to resize it. The choice applies to every PR and is remembered; the same button makes the panel float again, where you had it on this PR. Closing the panel gives GitHub the full width back. In a window under 1200 px there isn't room for both, so the panel floats until you widen it.

Behind the scenes, the extension scrapes the PR (title, branches, description, diff) and posts it to the review daemon, which finds your local checkout of that repo and silently materializes the PR head into a managed worktree. While that fetch runs, the panel shows "Preparing the repo…". Worktrees are detached (you can't accidentally commit into one) and are evicted least-recently-used past a 5 GiB budget.

## Select code

Your current selection goes along with the next message. It shows as a chip in the message box (`src/auth.ts:42–48 ×`), and then on the message you sent:

- **Line** — click a line number in the diff gutter.
- **Range** — shift-click to extend, or drag across lines.
- **Symbol** — Cmd-click (Ctrl-click on Linux/Windows) an identifier; the extension resolves the token under the cursor.
- **Review comment** — point at a review thread and click **Ask about this**. The whole thread goes along, replies included.

The selection is sticky until you clear (×) or replace it. Asking with no selection is allowed — it means "ask about this PR in general."

## Messages

Type anything in the message box; **Enter** sends (**Shift-Enter** for a newline). Use it for follow-ups, cross-cutting questions ("how does the auth flow work in this repo?"), or meta questions ("what should I be careful about in this PR?"). Answers stream in, one at a time, and the view follows until you scroll up; the round arrow goes back to the latest. While an answer is being written you can already type the next message, and **Stop** ends the answer there and keeps what was written.

The assistant gets the whole conversation with every message, including the code each message was about and what it read for its earlier answers. In a very long conversation the oldest tool results are shortened first (`max_history_chars`, see [Configuration](configuration.md)).

**Clear conversation…** in the **⋮** menu deletes the messages of this PR and lets you start over. It asks first, because they can't be brought back. Your notes stay.

## Actions

**Actions**, in the message box, are five ready-made investigations. Picking one sends it right away, about the current selection. They are shortcuts: anything they do, you can also ask for in your own words. One that doesn't fit the selection is off, and says what to select.

| Action | Needs | Ask this when… |
|---|---|---|
| **Find callers** | symbol | …you want to know where a function/constant is used, and whether only in tests (dead-code check included). |
| **Show history** | range or file | …you want to know when and why this code last changed — a commit timeline plus a synthesis of its trajectory. |
| **Related tests** | symbol, range, or file | …you want to know whether this code is tested and which test functions actually exercise it. |
| **Compare to base** | range or file | …you want a plain-English before/after of what this PR changed here, with the commits and any subtle behavioral shifts. |
| **Explain** | symbol, range, or file | …you want a line-referenced walkthrough of what the selected code does, in context. |

## What the assistant read

While the assistant works, a line says what it is doing ("Reading `auth.ts`…"). Afterwards that line becomes "Used 4 tools": click it for the list (file reads, searches, git log, …), and a tool for its input and the start of its result. Look here when you're skeptical of an answer: it shows exactly what evidence was gathered.

## Presentation effects

While answering, the assistant may highlight diff lines, attach a small annotation, scroll the diff to a cited location, or surface a link — only ever as part of answering *your* question. A bar above the message box counts them ("2 highlights · 1 annotation"):

- **Tour** takes you through them one by one, scrolling to each and showing what the assistant says about it. It never moves the page by itself.
- **✕** on that bar removes every effect. They also go when you send the next message or close the panel.
- **Show on diff**, under an answer, puts that answer's effects back and offers its tour again, also after a reload. Only one answer marks the diff at a time; that one says **On the diff**.
- The **⋮** menu in the title bar has **Let answers mark the diff**, which turns effects off for this session, and **Show captions**, which hides the labels but keeps the colours.

## Notes and severities

The conversation is the investigation; **notes** are the conclusions you intend to ship in the review.

- Type in the message box and click **Add note** instead of sending: the text becomes a note, with the current selection attached. The assistant is not involved.
- Notes carry a severity: **Info**, **Suggestion**, **Warning**, or **Critical**. Point at a note to edit its text or severity, or to delete it. Messages can't be edited — disagree with an answer by asking a follow-up.

### Save an answer as a note

Under every answer are buttons to copy it and to **save it as a note**: pick a severity (defaults to info), optionally edit the text, and it becomes a note linked back to the answer. Use this when an investigation result *is* the finding.

## Export

Click the share icon in the panel's title bar (**Export review draft**):

- **Content**: *Notes only* (clean draft) · *Notes + investigation context* (each note gets a collapsible "Investigation" detail) · *Full transcript* (personal reference).
- **Format**: *Markdown* — rendered draft, copied straight to your clipboard · *GitHub review (structured)* — a body plus per-file/line comment drafts shown for manual pasting.
- A minimum-severity filter lets you drop info/suggestion noise from the draft.

The Markdown draft groups notes Critical → Warning → Suggestion → Info. Paste it into GitHub's review composer ("Files changed" → *Review changes*). Libre CR never posts to GitHub itself — the structured format's inline comments are listed for you to paste one by one; direct OAuth posting is planned.

## The popup

The toolbar icon's popup shows:

- **Whether the daemon is connected**, and what to do if it isn't.
- **Recent** pull requests; click to jump back to one you reviewed yesterday.
- **Search** through every past conversation and note ("where did I discuss this connection-pool bug before?"). Matches are highlighted and link to the PR.
- The gear opens the [settings](configuration.md#the-settings-page).

## When the PR changes under you

Reopening a PR resumes its session: the conversation and notes are all there. If the author pushed new commits since your last visit, the daemon refreshes the worktree to the new head and the panel shows a banner:

> This PR has changed since your last review. Check that your notes still hold.

Notes are **not** auto-invalidated — you decide which still apply (edit or delete the rest). Dismissing the banner is remembered per head commit, so it reappears only if the PR moves again.

## Selector warnings

GitHub's markup changes over time. If the scraper hits an element it no longer fully recognizes, the panel shows a soft "Selector warnings" banner listing what looked off. Answers usually still work (the repo-side tools don't depend on the DOM); treat the banner as a heads-up that diff-anchored features (highlights, selections) may be degraded — and worth reporting.
