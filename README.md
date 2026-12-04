# Vencord AnalyseBehavior Plugin

A local-only Vencord userplugin that adds `/analysebehavior` to Discord so you can analyze a user's recent messages (plus reply-to and reply-from context) for bad-faith debate tactics using **Gemini API** or **Ollama**.

Nothing is ever posted to Discord—the analysis is displayed in a local popup modal with **Copy Report** and **Copy Transcript** buttons.

---

## Files
* `plugin/` — Vencord userplugin source (`index.tsx`, `fetcher.ts`, `formatter.ts`, `native.ts`, `ResultModal.tsx`, `defaultSkill.ts`, `styles.css`).
* `sync_to_vencord.ps1` — Copies `plugin/` into `<Vencord>/src/userplugins/analyseBehavior`.

---

## First-Time Setup (From-Source Vencord)
Custom `userplugins` require a from-source Vencord build rather than the prebuilt installer.

1. **Install prerequisites:** Node.js (LTS) and `pnpm` (`npm install -g pnpm`).
2. **Clone & install Vencord:**
   ```powershell
   cd "g:\My Drive\projects"
   git clone https://github.com/Vendicated/Vencord.git
   cd Vencord
   pnpm install
   ```
3. **Copy this plugin into Vencord:**
   ```powershell
   cd "g:\My Drive\projects\vencord_analyse_behavior"
   .\sync_to_vencord.ps1
   ```
   *(If your Vencord repo is somewhere else, pass `-VencordPath "C:\path\to\Vencord"`. You can also pass `-Build` to run `pnpm build` automatically.)*
4. **Build & inject into Discord:**
   ```powershell
   cd "g:\My Drive\projects\Vencord"
   pnpm build
   pnpm inject
   ```
   Choose your Discord installation when prompted, then restart Discord.

---

## Usage
1. Open **Discord Settings → Vencord → Plugins**, enable **AnalyseBehavior**, and click its ⚙️ icon to configure:
   * **Provider:** `Gemini API` or `Ollama (Local)`
   * **Gemini API Key & Model** (e.g., `gemini-2.5-flash`) or **Ollama URL & Model** (e.g., `http://localhost:11434`, `llama3.1:8b`, `num_ctx: 32768`)
   * **Anonymize Usernames** (optional)
   * **Analysis Skill (System Prompt):** Edit directly in settings anytime to refine your bad-faith rubric.
2. In any server or DM channel, run:
   ```
   /analysebehavior user:@someone
   ```
   Optional parameters:
   * `msgcount` — Number of target messages to fetch (default `100`, max `250`)
   * `skip` — Skip the most recent X messages from this user (default `0`, max `9975`)
   * `scope` — `Whole Server` (default) or `Current Channel`
   * `includereplies` — Include reply-to and reply-from context (default `true`)
3. If you click outside or close the popup modal, run **`/lastanalysis`** anytime to reopen the most recent analysis (even while it is still running in the background).
