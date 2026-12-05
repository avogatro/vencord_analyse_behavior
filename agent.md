# Project Concept & Progress (`agent.md`)

## 1. Goal
Build a **read-only, client-side Vencord plugin** (`AnalyseBehavior`) to analyze a Discord user's discussion history in any server (even without server owner/admin permissions) for bad-faith debate tactics, rhetorical sophistry, and psychological manipulation.

### Core Principles
* **Strictly Local / Read-Only:** Never posts messages or replies to Discord. All output appears in a local popup modal with copy buttons for human evaluation.
* **No Server Bot Required:** Uses the user's own Discord client session via Vencord.
* **Full Context (Including Blocked/Ignored & Non-Reply Answers):** Uses Discord's search API (`author_id` + `replied_to_user_id`), `MessageStore`, and `around` channel fetches (`limit: 25`), so blocked/ignored messages, stripped `referenced_message` parents, and preceding non-reply messages are all captured.
* **Editable 3-Axis "Skill" Rubric:** Stored in plugin settings with a one-click **Reset to Built-in Default** button and an optional **Custom Focus** field.
* **Multi-Provider LLM Support:** Supports **Google Gemini API**, **Ollama** (local), **Claude (Anthropic)**, and a universal **OpenAI-Compatible** client with presets for **LM Studio**, **OpenAI**, **DeepSeek**, **Kimi (Moonshot)**, and **MiniMax** (plus any custom Base URL).

---

## 2. Architecture & Design

### Slash Commands
* **`/analysebehavior`** (local-only Vencord built-in command)
  * `user` *(required, `USER`)* — Target user via `@` picker.
  * `msgcount` *(optional, `INTEGER`, default `100`, max `250`)* — Number of target user messages to fetch.
  * `skip` *(optional, `INTEGER`, default `0`, max `9975`)* — Skip the most recent X messages (for paginating older history in chunks).
  * `scope` *(optional, `STRING`, default `server`)* — `Whole Server` or `Current Channel`.
  * `includereplies` *(optional, `BOOLEAN`, default `true`)* — Includes `Replying to` parents, `Reply from` responses, and `Preceding msg` context.
* **`/analysechannel`** (local-only Vencord built-in command)
  * `channel` *(optional, `CHANNEL`)* — Channel/thread to analyze (defaults to current channel).
  * `channelid` *(optional, `STRING`)* — Raw channel/thread ID (overrides `channel`).
  * `skip` *(optional, `INTEGER`, default `0`, max `5000`)* — Skip the most recent X messages.
  * `msgcount` *(optional, `INTEGER`, default `250`, max `250`)* — Number of messages to fetch via `/channels/{id}/messages?limit=100`.
* **`/lastanalysis`** (local-only Vencord built-in command)
  * Reopens recent `/analysebehavior` or `/analysechannel` modals (up to last 5 runs).

### Pipeline
1. **Fetch (`plugin/fetcher.ts`):**
   * Paginates Discord search (`25`/page, `600ms` delay, `202`/`429` retry) starting at `offset = skip`.
   * Resolves missing `referenced_message` parents via `MessageStore` and `/channels/{id}/messages?around={id}&limit=25` (up to `40` requests).
   * Resolves immediately preceding non-reply channel messages from other users within `20` minutes (skipping same-author bursts within `3` minutes, up to `25` requests).
   * Fetches incoming replies via `replied_to_user_id` bounded to the target window (`min_id` / `max_id`).
2. **Format (`plugin/formatter.ts`):** Chronological timeline with `#channel`, timestamps, `↳ Replying to`, `↑ Preceding msg`, `↩ Reply from`, `@mention` resolution, `[Edited]`, `[Attachment]`, `[Embed]`, and optional username anonymization.
3. **Analyze (`plugin/native.ts`):** Runs in Electron's Node.js main process to bypass Discord CSP/CORS and calls Gemini (`generateContent`), Ollama (`/api/chat`), Claude (`/v1/messages`), or OpenAI-Compatible (`/chat/completions`), all with streaming/30-min timeouts where applicable.
4. **Display (`plugin/ResultModal.tsx` & `plugin/styles.css`):** Discord-themed modal rendering Markdown reports (`Parser.parse`), color-coded transcripts, **Copy Report**, **Copy Transcript**, and **Resend / Retry** (reuses cached transcript with latest settings).

---

## 3. Progress

### Completed
* [x] Defined slash command parameters, scope, and dual-provider spec.
* [x] Implemented full plugin in `plugin/` (`index.tsx`, `fetcher.ts`, `formatter.ts`, `native.ts`, `defaultSkill.ts`, `ResultModal.tsx`, `styles.css`).
* [x] Created `sync_to_vencord.ps1` (syntax validated; builds cleanly against Vencord).
* [x] Live-tested in Discord with Gemini & Ollama.
* [x] Added missing-parent resolution (`around` `limit: 25`), `@mention` resolution, preceding channel context (`↑ Preceding msg`), and follow-up context (`↓ Next msg`).
* [x] Upgraded skill to 3-axis rubric with Initiated vs. Reciprocated split scoring (proportional pushback not penalized) + `SkillPromptEditor` reset button + `customFocus`.
* [x] Added `/analysechannel` (`channel`, `channelid`, `skip`, `msgcount`), `/channels/{id}/messages` sequential paging, `DEFAULT_CHANNEL_ANALYSIS_SKILL`, and right-click **Analyse Channel** (`channel-context`, `thread-context`, `gdm-context`) menus.
* [x] Added Claude (`/v1/messages`) and universal OpenAI-Compatible (`/chat/completions`) provider support with quick presets for LM Studio, OpenAI, DeepSeek, Kimi, and MiniMax.
* [x] Added `.github/workflows/release.yml` and cross-platform zero-compile `installer/` scripts (`install.cmd`, `install.ps1`, `uninstall.cmd`, `uninstall.ps1`, `install.sh`).

### Remaining / Potential Future Ideas
* Optional chunked map-reduce mode for analyzing >250 messages or smaller local context windows.
