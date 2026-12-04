# Project Concept & Progress (`agent.md`)

## 1. Goal
Build a **read-only, client-side Vencord plugin** (`AnalyseBehavior`) to analyze a Discord user's discussion history in any server (even without server owner/admin permissions) for bad-faith debate tactics and manipulative rhetoric.

### Core Principles
* **Strictly Local / Read-Only:** Never posts messages or replies to Discord. All output appears in a local popup modal with copy buttons for human evaluation.
* **No Server Bot Required:** Uses the user's own Discord client session via Vencord.
* **Full Context (Including Blocked/Ignored):** Uses Discord's search API (`author_id` + `replied_to_user_id`), so messages from blocked or ignored users are still included in the transcript without needing to manually expand them in the UI.
* **Editable "Skill" Rubric:** The bad-faith analysis prompt is stored as a multiline plugin setting so it can be iterated and improved without rebuilding the plugin.
* **Dual LLM Support (v1):** Supports both **Google Gemini API** (cloud) and **Ollama** (local, privacy-preserving, with configurable `num_ctx`).

---

## 2. Architecture & Design

### Slash Command
`/analysebehavior` (local-only Vencord built-in command)
* `user` *(required, `USER`)* — Target user via `@` picker.
* `msgcount` *(optional, `INTEGER`, default `100`, max `250`)* — Number of target user messages to fetch.
* `skip` *(optional, `INTEGER`, default `0`, max `9975`)* — Skip the most recent X messages (for paginating older history in chunks).
* `scope` *(optional, `STRING`, default `server`)* — `Whole Server` or `Current Channel`.
* `includereplies` *(optional, `BOOLEAN`, default `true`)* — Includes both what the user replied to (`referenced_message`) and replies from other users (`replied_to_user_id`).

### Pipeline
1. **Fetch (`plugin/fetcher.ts`):** Paginates Discord's search API (`25` messages/page, `600ms` delay, `202`/`429` retry handling) for `author_id` and `replied_to_user_id`.
2. **Format (`plugin/formatter.ts`):** Sorts chronologically, attaches `#channel`, timestamps, `Replying to` / `Reply from` context, `[Edited]`, `[Attachment]`, `[Embed]`, and optional username anonymization (`TargetUser`, `OtherUser_1`, ...).
3. **Analyze (`plugin/native.ts`):** Runs in Electron's Node.js main process to bypass Discord's CSP/CORS and calls Gemini (`generateContent`) or Ollama (`/api/chat`).
4. **Display (`plugin/ResultModal.tsx`):** Shows live fetch/analysis progress, then renders **Analysis Report** and **Raw Transcript** tabs with **Copy Report** and **Copy Transcript** buttons.

---

## 3. Progress

### Completed
* [x] Defined slash command parameters, scope, and dual-provider spec.
* [x] Implemented plugin source in `plugin/`:
  * `index.tsx` (command, settings including `customFocus`, orchestration)
  * `fetcher.ts` (search pagination, missing parent resolution via `MessageStore` + `around`, reply matching)
  * `formatter.ts` (chronological transcript, `@mention` resolution, anonymization)
  * `native.ts` (Gemini API & Ollama clients)
  * `defaultSkill.ts` (three-axis Epistemic, Sophistry/Disruption, and Psychological/Emotional Manipulation rubric with anti-false-positive rules, counts, and initiation vs. retaliation tracking)
  * `ResultModal.tsx` & `styles.css` (modal UI & copy actions)
* [x] Created `sync_to_vencord.ps1` (syntax validated with PowerShell parser) and `README.md`.
* [x] Built and live-tested in Discord (`E:\Vencord`).

### Remaining / Next Steps
* [ ] Re-sync & rebuild after v1.1 upgrades (`fetcher` parent resolution + upgraded two-axis skill).
* [ ] Tune `customFocus` / `defaultSkill.ts` further based on live test runs.

---

## 4. Future Ideas (Post-v1)
* Render formatted Markdown inside `ResultModal.tsx` instead of plain `<pre>` text.
* Add an optional **chunked map-reduce** mode for analyzing >250 messages or smaller local Ollama context windows.
* Add a right-click **User Context Menu** shortcut ("Analyse Behavior") in addition to `/analysebehavior`.
