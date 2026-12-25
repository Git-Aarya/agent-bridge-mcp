# 3-Agent Cockpit IDE Layout

Replicate the side-by-side **Claude Code + Gemini (Antigravity) + Codex** workspace layout in Antigravity IDE (or VS Code):

```text
┌───────────────────┬───────────────────────────────────────┬───────────────────┐
│  Activity Bar     │  README.md   │  Agent Bridge (auto)   │  Gemini / AGY     │
│  (top icons)      │                                       │  (Right Sidebar)  │
├───────────────────┤                                       │                   │
│  Explorer         │             Code Editor               │                   │
│  ▸ Project Files  │                                       │                   │
│  ▾ Claude Code    │                                       │                   │
│    (dragged into  ├───────────────────────────────────────┤                   │
│     Explorer)     │  Problems │ Output │ Terminal │ Codex │                   │
│                   │            Codex Chat Panel           │                   │
│  ▸ Outline        │            (Bottom Panel)             │                   │
└───────────────────┴───────────────────────────────────────┴───────────────────┘
```

---

## Option A: 1-Click Profile Import (Recommended)

1. In Antigravity IDE (or VS Code), press **`Ctrl+Shift+P`** (`Cmd+Shift+P` on macOS) and run:
   **`Profiles: Import Profile...`**
2. Select [`agent-bridge-cockpit.code-profile`](./agent-bridge-cockpit.code-profile) (or paste its raw GitHub URL:
   `https://raw.githubusercontent.com/Git-Aarya/agent-bridge-mcp/main/ide-setup/agent-bridge-cockpit.code-profile`).
3. Click **Create Profile** — this applies the sanitized layout settings, sidebar/panel placement, and installs:
   - **Claude Code** (`anthropic.claude-code`)
   - **Codex** (`openai.chatgpt`)
4. Run `npm run setup` from the repo root (and reload the IDE window) to wire the global MCP bridge + auto-opening **Agent Bridge** editor tab.

> **Privacy:** `agent-bridge-cockpit.code-profile` is completely sanitized — it contains only UI layout settings, panel placement (`views.customizations`), and the two AI extension IDs (no accounts, tokens, local paths, or unrelated extensions).

---

## Option B: Keep Your Existing Profile (30-Second Manual Setup)

If you prefer not to create a new profile:

1. **Install the AI extensions** (in Antigravity IDE, Gemini is built in on the right):
   - `anthropic.claude-code` (**Claude Code for VS Code**)
   - `openai.chatgpt` (**Codex – OpenAI's coding agent**)
2. **Optional settings** — merge [`settings.cockpit.json`](./settings.cockpit.json) into your `settings.json` (puts the Activity Bar icons at the top, keeps the bottom panel compact, and uses compact zoom `-1.2` so all 3 agents + code fit comfortably).
3. **Drag the two panels into place** (takes 10 seconds):
   - **Claude Code → Left Explorer**: Open Claude Code, drag its **Claude Code** view header straight into the **Explorer** sidebar (between your project files and Outline), and collapse the project files section whenever you want full height for Claude.
   - **Codex → Bottom Panel**: Drag the **Codex** panel header down into the **Bottom Panel** tab strip (next to `Problems | Output | Terminal`), and right-click the bottom panel bar → **Align Panel → Center**.
   - **Gemini / Antigravity**: Stays docked in the **Right Secondary Sidebar**.
   - **Agent Bridge Dashboard**: Automatically pops open as a tab in the **Center Editor** next to your open files whenever you run `/bridge`, `$bridge`, or ask Gemini to collaborate.
