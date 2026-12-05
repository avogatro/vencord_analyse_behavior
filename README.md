# Vencord AnalyseBehavior Plugin

A local-only Vencord userplugin that adds `/analysebehavior`, `/analysechannel`, and `/lastanalysis` to Discord so you can analyze a user's messages or an entire channel/thread for bad-faith debate tactics using **Gemini**, **Ollama**, **Claude**, or any **OpenAI-Compatible** provider (**LM Studio**, **OpenAI**, **DeepSeek**, **Kimi**, **MiniMax**, etc.).

Nothing is ever posted to Discord—the analysis is displayed in a themed local popup modal with **Analysis Report** (rendered Markdown), **Raw Transcript**, **Copy Report**, **Copy Transcript**, and **Resend / Retry** buttons.

---

## Files
* `plugin/` — Vencord userplugin source:
  * `index.tsx` — Slash commands (`/analysebehavior`, `/lastanalysis`), plugin settings, `SkillPromptEditor`, and modal orchestration.
  * `fetcher.ts` — Discord search pagination (`author_id`, `replied_to_user_id`), missing reply-parent resolution (`MessageStore` + `around` `limit: 25`), and preceding channel message context (`20` min window).
  * `formatter.ts` — Chronological transcript builder, `@mention` resolution, and optional username anonymization.
  * `defaultSkill.ts` — Built-in 3-axis bad-faith debate analysis skill (Epistemic Bad Faith, Rhetorical Sophistry, Psychological Manipulation).
  * `native.ts` — Electron main-process HTTP client for Gemini, Ollama, Claude, and OpenAI-Compatible APIs.
  * `ResultModal.tsx` & `styles.css` — Discord-themed modal UI with Markdown report rendering, formatted transcript view, copy actions, and **Resend**.
* `installer/` — Zero-compile install/uninstall helpers (`install.cmd`, `install.ps1`, `uninstall.cmd`, `uninstall.ps1`, `install.sh`).
* `.github/workflows/release.yml` — GitHub Actions workflow that builds a prebuilt `AnalyseBehavior-Vencord.zip` release.
* `sync_to_vencord.ps1` — Copies `plugin/` into `<VencordPath>\src\userplugins\analyseBehavior` and optionally runs `pnpm build`.
* `agent.md` — Project concept, architecture, and progress log.

---

## Option 1: Prebuilt Install (No Compiling Required)
1. Download **`AnalyseBehavior-Vencord.zip`** from the **[Releases](../../releases)** page.
2. Extract it to a **permanent** folder (for example `C:\Vencord-AnalyseBehavior`). *(Do not delete this folder after installing—Discord loads the plugin directly from its `dist\` subfolder.)*
3. Run the installer:
   * **Windows:** Double-click **`install.cmd`** (or run `.\install.ps1` in PowerShell).
   * **macOS / Linux:** Run `chmod +x install.sh && ./install.sh`.
4. Choose your Discord installation when prompted, then completely restart Discord and enable **AnalyseBehavior** under **Settings → Vencord → Plugins**.

*(To remove it later, run **`uninstall.cmd`** / `.\uninstall.ps1` or `./install.sh uninstall`.)*

---

## Option 2: First-Time Setup (From-Source Vencord)
Custom `userplugins` require a from-source Vencord build rather than the prebuilt installer.

> **Important (Windows):** Clone Vencord onto a **local NTFS drive** (such as `C:\dev\Vencord`), **not** inside a cloud-synced virtual drive (Google Drive / OneDrive), because virtual filesystems often break `pnpm` symlinks with `EPERM`.

1. **Install prerequisites:** Node.js (LTS) and `pnpm` (`npm install -g pnpm`).
2. **Clone & install Vencord:**
   ```powershell
   mkdir C:\dev
   cd C:\dev
   git clone https://github.com/Vendicated/Vencord.git
   cd C:\dev\Vencord
   pnpm install
   ```
3. **Sync & build this plugin into Vencord:**
   ```powershell
   cd <path-to-this-repo>
   .\sync_to_vencord.ps1 -VencordPath "C:\dev\Vencord" -Build
   ```
   *(You can also set `$env:VENCORD_PATH` so you don't need to pass `-VencordPath` each time.)*
4. **Inject into Discord (first time only):**
   ```powershell
   cd C:\dev\Vencord
   pnpm inject
   ```
   Choose your Discord installation when prompted, then restart Discord. (After future plugin edits, just re-run `.\sync_to_vencord.ps1 -Build` and press `Ctrl + R` in Discord.)

*(Optional for VS Code IntelliSense: copy `tsconfig.example.json` to `tsconfig.json` and adjust the `../Vencord` paths to match your local Vencord clone.)*

---

## Usage
1. Open **Discord Settings → Vencord → Plugins**, enable **AnalyseBehavior**, and click its ⚙️ icon to configure:
   * **Provider:** `Gemini API`, `Ollama (Local)`, `Claude (Anthropic)`, or `OpenAI-Compatible`
   * **Gemini API:** Key, Model (`gemini-3.8-flash`), Fallback (`gemini-3.5-flash-lite` on 503/429)
   * **Ollama (Local):** URL (`http://localhost:11434`), Model (`gemma4:latest`, `qwen3.6:35b-a3b`), Context (`num_ctx`, default `32768`)
   * **Claude (Anthropic):** API Key, Model (`claude-sonnet-5-5`), optional Base URL (`https://api.anthropic.com`)
   * **OpenAI-Compatible:** One-click presets for **LM Studio**, **OpenAI**, **DeepSeek**, **Kimi (Global/CN)**, and **MiniMax**, or any custom Base URL + API Key + Model.
   * **Anonymize Usernames** (replaces names with `TargetUser`, `OtherUser_1`, etc.)
   * **Custom Focus (Optional):** Short extra rules appended to the skill prompt.
   * **User & Channel Analysis Skills:** Both `/analysebehavior` and `/analysechannel` prompts are editable in settings, each with a **Reset to Built-in Default** button.
2. **Analyze a single user:** Right-click any username in chat or the member list → **Analyse Behavior** (Whole Server 100, Current Channel 100, or Whole Server 250), **or** run:
   ```
   /analysebehavior user:@someone
   ```
   Optional parameters:
   * `msgcount` — Number of target messages to fetch (default `100`, max `250`)
   * `skip` — Skip the most recent X messages from this user (default `0`, max `9975`)
   * `scope` — `Whole Server` (default) or `Current Channel`
   * `includereplies` — Include reply-to, reply-from, preceding, and follow-up channel context (default `true`)
3. **Analyze an entire channel or thread:** Right-click any channel/thread → **Analyse Channel**, **or** run:
   ```
   /analysechannel
   ```
   Optional parameters:
   * `channel` — Channel/thread picker (defaults to current channel)
   * `channelid` — Raw channel/thread ID (overrides `channel` if provided)
   * `skip` — Skip the most recent X messages (default `0`, max `5000`)
   * `msgcount` — Number of messages to analyze (default `250`, max `250`)
4. **Reopen, History, Save & Resend:**
   * Run **`/lastanalysis`** anytime to reopen and switch between your last **5** analyses (even while running in the background).
   * Click **Save .md** to download the Markdown report, or **Resend** / **Resend to LLM** if an LLM request errors.

---

## Publishing a Prebuilt Release (Maintainers)
* **Automatic tag release:**
  ```powershell
  git tag v1.0.0
  git push origin v1.0.0
  ```
* **Manual rolling build:** Open the **Actions** tab on GitHub → **Build Prebuilt Vencord Release** → **Run workflow**.
