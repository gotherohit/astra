# Astra (`@gotherohit/astra`)

An agentic terminal UI harness built with **React + Ink**, **TypeScript (ESM)**, and the **Vercel AI SDK**. Designed with strict separation between core agent logic and terminal UI, token efficiency, and security-first tool permissions.

## Features

- **Multi-Provider & Custom Models**
  - Supports **OpenAI**, **Anthropic**, **Google Gemini**, **Google Vertex AI (GCP / ADC)**, **DeepSeek**, **xAI (Grok)**, **Mistral AI**, **Groq**, **OpenRouter**, and local **Ollama** (with automatic `/models` discovery).
  - Curated defaults via a cached registry, plus **local custom model IDs** saved in `~/.astra/config.json` via `/config` or `/model <model-id>` — use any newly released provider model (including Vertex Gemini and Claude-on-Vertex models) without waiting for an online registry update.
  - Resolves API keys from environment variables first (with an optional user-only credential store at `~/.astra/astra-cred.json`), or authenticates to **Google Cloud Vertex AI** keyless via **Google Application Default Credentials (ADC)** (`gcloud auth application-default login` or `GOOGLE_APPLICATION_CREDENTIALS`).
- **Core Agentic Toolset**
  - `read` — Line-numbered file reader with `offset`/`limit` paging.
  - `glob` — Recursive file discovery (ignores `node_modules`, `.git`, `dist` by default).
  - `grep` — Regex search with glob filters, case-insensitive mode, and binary skipping.
  - `write` — Create or overwrite files with automatic parent directory creation.
  - `edit` — Surgical search-and-replace editing with uniqueness checks and optional `replaceAll`.
  - `bash` — Shell execution with timeout, output caps, exit codes, and cancellation.
  - `web_search` — Fast, zero-API-key web search (DuckDuckGo HTML by default, or Tavily/Brave when `TAVILY_API_KEY` / `BRAVE_API_KEY` is set) for researching concepts and discovering URLs without launching a browser.
  - `web_fetch` — Public HTTP/HTTPS page fetcher with HTML-to-text cleanup and SSRF protection blocking local/private network addresses.
  - `browser` — Persistent Chrome/Edge/Chromium automation via `playwright-core` (`navigate`, `snapshot` with numbered `[e1]` element refs, `click`, `type`, `scroll`, `tabs`, `screenshot` returned directly as multimodal images).
  - `computer` — Cross-platform desktop computer use (`screenshot` with HiDPI coordinate mapping, `click`, `double_click`, `right_click`, `drag`, `type`, `key`, `scroll`, `list_windows`, `focus_window`), strictly gated as high-risk in `PermissionManager`.
  - `load_skill` — Loads full `SKILL.md` instructions on demand.
  - `project_memory` — Saves, lists, or deletes persistent per-workspace facts and user preferences stored under `~/.astra/memory/`.
  - `delegate_research` — Runs an isolated read-only research subagent (up to 10 steps) so large codebase investigations don't bloat the main context window.
  - `delegate_task` — Fans out 1–5 independent read-only analysis/research workers concurrently (`Promise.all`) with strict workspace boundary enforcement and optional web access.
- **Plan Mode (`/plan` & Web Studio Toggle)**
  - Toggle read-only **Plan Mode** (`/plan [on|off|approve]` in CLI or the **Plan** button in Web Studio) so Astra inspects code and proposes a step-by-step plan before any mutating tool (`write`, `edit`, `bash`, `browser`, `computer`) is allowed to execute.
- **Persistent Project Memory (`/memory` & `Settings → Memory`)**
  - Cross-session per-workspace memory stored outside git in `~/.astra/memory/<workspace-hash>.json` and auto-injected into every turn's system prompt.
- **Custom Slash Commands & Post-Edit Hooks**
  - Drop Markdown prompt templates in `<workspace>/.astra/commands/<name>.md` or `~/.astra/commands/<name>.md` (with `$ARGUMENTS` and `$1`/`$2` expansion) to add reusable `/commands`.
  - Configure `<workspace>/.astra/hooks.json` (`postEdit` / `postWrite` glob rules) to run formatters, typecheckers, or linters automatically after file changes and feed output back to Astra.
- **Live Cost Estimator (`$`) & Markdown Session Export (`/export`)**
  - Tracks estimated USD spend per model in `/usage` and the Web Studio topbar alongside token count.
  - Export any session (including tool call traces and compacted working memory) to Markdown via `/export` in CLI or the **Export** button in Web Studio.
- **Voice Mode (CLI + Web Studio)**
  - **Web Studio (`astra ui`):** Push-to-talk mic button + hands-free continuous Voice Mode toggle in the composer, live voice status bar with interrupt/barge-in, and `Settings → Voice` configuration.
  - **CLI (`astra voice` or `/voice`):** Interactive push-to-talk terminal panel (`Space` to record/stop, `t` to toggle spoken replies, `Esc` to exit) with zero-install OS audio capture & TTS on Windows/macOS/Linux.
  - **Pluggable STT & TTS (`~/.astra/config.json`):** Single-dropdown `Settings → Voice` with contextual API key input (Groq `whisper-large-v3`, OpenAI `gpt-4o-transcribe` / `gpt-4o-mini-tts`, Google Gemini audio, or browser Web Speech API), hallucination filtering, and offline OS-native TTS (`System.Speech` / `say` / `espeak-ng`).
- **MCP Servers & Connectors (Local stdio + HTTP/HTTPS)**
  - Supports **local stdio MCP servers** (`command`, `args`, `env`, `cwd`) and **local/remote HTTP & HTTPS MCP connectors** (modern Streamable HTTP with automatic SSE fallback + Bearer/`${ENV_VAR}` headers).
  - Standard `mcpServers` JSON format in `~/.astra/mcp.json` (global) and `<workspace>/.astra/mcp.json` (project-scoped overrides).
  - Manage, add, **edit/rename**, enable/disable, reload, or inspect **secret-redacted diagnostic logs** (HTTP/SSE fallback trace + live stdio `stderr`) interactively in `/mcp` and Web Studio `Settings → MCP` — all MCP tools run through Astra's permission prompt and work across every LLM provider.
- **Agent Skills (`SKILL.md`), Multimodal File Attachments (`@file`, Images, PDFs) & Unified Form Dialogs**
  - Discovers `SKILL.md` skills from `~/.astra/skills/`, `~/.agents/skills/`, and `<workspace>/.astra/skills/` (compatible with Claude Code / Agent Skills format).
  - Typing `/` opens a live filterable command & skill dropdown; typing `@` attaches workspace files across **images** (`.png`, `.jpg`, `.webp`, `.gif`), **PDFs** (`.pdf`), and **text/code/data** (`.txt`, `.md`, `.csv`, `.py`, `.ts`, `.json`, `.yaml`, `.sql`, etc.) — including quoted paths with spaces (`@"sales report.csv"`) and one-shot `astra -p "explain @chart.png"`.
  - All-in-one single-screen form popups for `/config` and `/mcp` (switch fields with `↑/↓`/`Tab`, cycle options with `←/→`, edit any field freely before saving).
  - Automatic file checkpoints before every `edit`/`write` — revert the last agent turn anytime with `/undo`, inspect changes with `/diff`, or run one-shot scripts with `astra -p "..."`.
- **Permission & Safety Gate**
  - Interactive approval prompts (**Allow once**, **Allow for this session**, **Deny**) for mutating/network tools and out-of-workspace file access.
  - Escalates destructive shell commands and out-of-workspace writes to high risk (never auto-approved by session allow).
  - Fails closed if no approval handler is attached.
- **Token-Efficient Agent Loop & Session Persistence**
  - Multi-step streaming loop with parallel execution for safe read-only tool batches, live reasoning/tool-prep telemetry, and provider-aware `/effort` controls.
  - Industry-grade `/compact [focus]` (tool-aware structured summarization, sliding-window recent-turn retention, token savings stats, and automatic compaction near context budget).
  - Per-folder session history saved automatically in `~/.astra/sessions/` — resume any past session in a workspace via `/resume` or `astra --resume`, plus persistent Up/Down prompt history in `~/.astra/history.json`.
  - Automatic loading of workspace instructions (`ASTRA.md`, `CLAUDE.md`, or `GEMINI.md`).
- **Built-in Local Web Studio UI (`astra ui`)**
  - Launch a full Dark/Light studio UI in your browser on Windows, macOS, or Linux via `astra ui` (no separate installer or signing required).
  - Calm Sessions-focused sidebar with unified tabbed **Settings** (**Models** · **MCP** · **Skills** · **Memory** · **Voice** · **General**), a compact fixed-width topbar (**Effort** · **Plan** · **Diff** · **`⋯` Session Actions** [Undo, Compact, Export, Project Memory] · **Live Token & `$` Cost chip**), a single `+` composer menu (`Upload file or image`, `@file`, `/skill`), drag-and-drop & `Ctrl+V` screenshot paste with live preview chips, studio-grade formatted responses (syntax-highlighted code blocks, GFM tables, callouts, checklists) with a **single collapsible `Worked through N steps` box** once done, topbar syntax-colored **Git Diff**, and **per-turn `Restore before this turn`** file rollback.
  - Shares the exact same `AstraAgent`, `~/.astra/` sessions, providers (incl. GCP Vertex ADC), MCP connectors, skills, checkpoints, and `/compact` as the CLI — and updates in lockstep via `astra update`.
  - Secured strictly on `127.0.0.1` with a per-launch 256-bit auth token (`HttpOnly; SameSite=Strict` cookie) plus Host/Origin checks.
- **Built-in Update Check, Self-Update & Self-Uninstall**
  - Non-blocking background update check (24h cached) notifies you in the header when a newer version is available on npm.
  - Run `astra update` from your terminal to upgrade to the latest release without touching `~/.astra/` config or credentials.

## Installation

### Prerequisites

- **Node.js 22+**

### Global Install (npm)

```bash
npm install -g @gotherohit/astra
astra
```

Or run directly without installing:

```bash
npx @gotherohit/astra
```

### Updating

```bash
astra update
```

### Uninstalling

Remove Astra either with its built-in uninstaller or directly via your package manager:

```bash
# Built-in uninstaller (auto-detects npm / pnpm / bun, asks before deleting ~/.astra/)
astra uninstall
astra uninstall --purge --yes   # non-interactive removal including ~/.astra/

# Or directly via npm
npm uninstall -g @gotherohit/astra
```

Local config, credentials, MCP settings, skills, and sessions live strictly under `~/.astra/` (nothing is written to system registries or background services). Delete `~/.astra/` manually if you uninstalled via `npm uninstall` and want a complete wipe.

### Install Directly from GitHub (before npm publish)

```bash
npm install -g github:gotherohit/astra
astra
```

### Local Development

```bash
git clone https://github.com/gotherohit/astra.git
cd astra
npm install
npm run dev
```

To test the global `astra` command from your local checkout:

```bash
npm run build
npm link
astra
```

On first launch, run `/config` inside Astra to choose a provider, select or enter a model ID, and configure your API key (or rely on `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` in your environment).

## CLI Usage

```bash
astra                       # Launch the interactive terminal harness
astra ui                    # Launch the local Web Studio UI (127.0.0.1, --port / --no-open)
astra voice                 # Launch directly into CLI Voice Mode (or run /voice anytime)
astra -p "<prompt>"         # One-shot / headless CLI mode (supports piped stdin)
astra -p "<prompt>" --yes   # One-shot mode allowing non-destructive tools
astra --resume, -r          # Pick and resume a saved session in the current folder
astra update                # Update @gotherohit/astra to the latest version
astra uninstall [--purge]   # Uninstall Astra (add --purge to also delete ~/.astra/)
astra --version             # Show installed version
astra --help                # Show CLI help
```

## Slash Commands & Shortcuts

| Command | Description |
| --- | --- |
| `/config` | Interactive provider, model, API key, or GCP Vertex ADC setup |
| `/model [model-id]` | Switch models or add/save any custom model ID immediately |
| `/effort [level]` | Set reasoning effort (`auto`, `low`, `medium`, `high`) on supported providers |
| `/mcp [list\|reload]` | Manage local (stdio) & HTTP/HTTPS MCP connectors (alias: `/connectors`) |
| `/skills [create <name>\|reload]` | List, create, or reload `SKILL.md` agent skills |
| `/<skill-name> [prompt]` | Run any installed skill directly |
| `/<custom-command> [args]` | Run any custom `.astra/commands/<name>.md` prompt template (`$ARGUMENTS`, `$1`) |
| `/plan [on\|off\|approve]` | Toggle read-only Plan Mode so Astra plans before any mutating tool can run |
| `/memory [list\|add\|forget\|clear]` | Manage persistent per-workspace memories (`~/.astra/memory/`) |
| `/voice` | Toggle interactive CLI / Web Studio Voice Mode |
| `/export` | Export the current session transcript (with tool traces & cost) to Markdown |
| `/resume` | Pick and resume any saved session in the current folder (alias: `/sessions`) |
| `/new` | Start a fresh session while keeping prior sessions saved |
| `/compact [focus]` | Compact older turns into structured working memory (keeps recent turns) |
| `/undo` | Revert all file edits/writes from the most recent agent turn |
| `/diff` | Show git status and uncommitted diff summary |
| `/steps` | Expand full intermediate tool steps from the last turn (alias: `/trace`) |
| `/status` | Show workspace dashboard (model, effort, MCP, skills, checkpoints, usage) |
| `/usage` | Show session token usage, estimated USD cost, and turn count |
| `/permissions [reset]` | View or clear session-approved tools |
| `/update` | Check npm for a newer version of Astra |
| `/clear` | Clear screen and start a fresh session |
| `/help` | Display commands and shortcuts |
| `/exit` | Exit Astra |

- **`Esc`** — Cancel active generation/tool call, deny a pending permission prompt, or close a dialog
- **`↑` / `↓`** — Cycle through previous prompts
- **`Ctrl+C`** — Exit Astra

## Project Structure

```text
src/
├── index.tsx                  # CLI entrypoint (lazy subcommand boot: TUI, ui, voice, -p, update, uninstall)
├── meta.ts                    # Dynamic package name/version loader
├── App.tsx                    # Root TUI state & command orchestration
├── agent/
│   ├── AstraAgent.ts          # Multi-step streaming loop, Plan Mode gate, parallel batching, instant abort
│   ├── context.ts             # Token budgeting, multi-turn tool memory, truncation, /compact summarization
│   ├── cost.ts                # Per-model USD cost estimator & formatter
│   ├── effort.ts              # Provider-aware reasoning effort options
│   ├── model.ts               # Provider SDK adapter resolution
│   ├── permissions.ts         # Permission policy & high-risk command/path guards
│   ├── systemPrompt.ts        # Environment, ASTRA.md/CLAUDE.md, Plan Mode & Project Memory prompt builder
│   ├── browser/               # Persistent Playwright Chromium session & element-ref snapshots
│   ├── computer/              # Cross-platform desktop computer use driver
│   ├── types.ts               # Shared pure-TS types
│   └── tools/                 # read, glob, grep, write, edit, bash, web_search, web_fetch, browser, computer, project_memory, delegate_research, delegate_task, load_skill
├── cli/                       # Headless one-shot (`astra -p`) runner
├── commands/                  # Built-in slash command parser & custom .astra/commands/*.md loader
├── components/                # Ink UI components (ResponseView, PermissionPrompt, ConfigWizard, VoiceModePanel, etc.)
├── config/                    # ~/.astra/config.json, provider registry, GCP Vertex ADC, credential stores
├── hooks/                     # Post-edit / post-write glob hook runner (.astra/hooks.json)
├── mcp/                       # Local stdio & HTTP/HTTPS MCP connector manager
├── memory/                    # Persistent per-workspace project memory (~/.astra/memory/)
├── skills/                    # SKILL.md discovery & scaffolding
├── storage/                   # Per-folder sessions, prompt history & Markdown session export
├── voice/                     # Pluggable STT (Groq/OpenAI/Gemini/Browser), hallucination filter & TTS
├── web/                       # Local Web Studio HTTP/SSE server & SPA assets (public/)
└── updater/                   # Cached npm update checker, `astra update` & `astra uninstall`
```

## Development & Releases

```bash
npm run build          # Strict TypeScript compilation (tsc)
npm test -- --run      # Run unit test suite (Vitest)
```

To release a new version to npm (via [publish.yml](.github/workflows/publish.yml)):

```bash
npm version patch      # or minor / major — updates package.json and creates a v* git tag
git push origin main --follow-tags
```
