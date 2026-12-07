# Astra (`astra-tui`)

An agentic terminal UI harness built with **React + Ink**, **TypeScript (ESM)**, and the **Vercel AI SDK**. Designed with strict separation between core agent logic and terminal UI, token efficiency, and security-first tool permissions.

## Features

- **Multi-Provider & Custom Models**
  - Supports **OpenAI**, **Anthropic**, and **OpenAI-compatible** endpoints (including local **Ollama** with automatic `/models` discovery).
  - Curated defaults via a cached registry, plus **local custom model IDs** saved in `~/.astra/config.json` via `/config` or `/model <model-id>` — use any newly released provider model without waiting for an online registry update.
  - Resolves API keys from environment variables first, with an optional local credential store (`~/.astra/astra-cred.json`, user-only permissions).
- **Core Agentic Toolset**
  - `read` — Line-numbered file reader with `offset`/`limit` paging.
  - `glob` — Recursive file discovery (ignores `node_modules`, `.git`, `dist` by default).
  - `grep` — Regex search with glob filters, case-insensitive mode, and binary skipping.
  - `write` — Create or overwrite files with automatic parent directory creation.
  - `edit` — Surgical search-and-replace editing with uniqueness checks and optional `replaceAll`.
  - `bash` — Shell execution with timeout, output caps, exit codes, and cancellation.
  - `web_fetch` — Public HTTP/HTTPS page fetcher with HTML-to-text cleanup and SSRF protection blocking local/private network addresses.
- **Permission & Safety Gate**
  - Interactive approval prompts (**Allow once**, **Allow for this session**, **Deny**) for mutating/network tools and out-of-workspace file access.
  - Escalates destructive shell commands and out-of-workspace writes to high risk (never auto-approved by session allow).
  - Fails closed if no approval handler is attached.
- **Token-Efficient Agent Loop**
  - Multi-step streaming loop with parallel execution for safe read-only tool batches.
  - Bounded conversation history, head+tail tool output truncation for the LLM, and `/compact` conversation summarization.
  - Automatic loading of workspace instructions (`ASTRA.md`, `CLAUDE.md`, or `GEMINI.md`).
- **Clean Terminal UX**
  - Flicker-free scrollback via Ink `<Static>`, preserved tool-call history, terminal markdown/code block rendering, live status bar, Up/Down prompt history, and `Esc` cancellation for in-flight runs.

## Getting Started

### Prerequisites

- **Node.js 22+** (tested on Node 24)
- An API key for OpenAI / Anthropic, or a local Ollama instance

### Install & Run

```bash
git clone https://github.com/gotherohit/astra.git
cd astra
npm install
npm run dev
```

For a production build:

```bash
npm run build
npm start
```

On first launch, run `/config` inside Astra to choose a provider, select or enter a model ID, and configure your API key (or rely on `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` in your environment).

## Commands & Shortcuts

| Command | Description |
| --- | --- |
| `/config` | Interactive provider, model, and API key setup |
| `/model [model-id]` | Switch models or add/save any custom model ID immediately |
| `/usage` | Show session token usage and turn count |
| `/compact` | Summarize earlier turns into compact working memory |
| `/permissions [reset]` | View or clear session-approved tools |
| `/clear` | Clear conversation history |
| `/help` | Display commands and shortcuts |
| `/exit` | Exit Astra |

- **`Esc`** — Cancel active generation/tool call, deny a pending permission prompt, or close a dialog
- **`↑` / `↓`** — Cycle through previous prompts
- **`Ctrl+C`** — Exit Astra

## Project Structure

```text
src/
├── index.tsx                  # Ink entrypoint
├── App.tsx                    # Root TUI state & command orchestration
├── agent/
│   ├── AstraAgent.ts          # Multi-step streaming loop, parallel tool batching, cancellation
│   ├── context.ts             # Token budgeting, tool output truncation, /compact summarization
│   ├── model.ts               # Provider SDK adapter resolution
│   ├── permissions.ts         # Permission policy & high-risk command/path guards
│   ├── systemPrompt.ts        # Environment + project instruction prompt builder
│   ├── types.ts               # Shared pure-TS types
│   └── tools/                 # read, glob, grep, write, edit, bash, web_fetch
├── commands/                  # Slash command parser & help text
├── components/                # Ink UI components (ResponseView, PermissionPrompt, ConfigWizard, etc.)
└── config/                    # ~/.astra/config.json, provider registry, credential stores
```

## Development & Tests

```bash
npm run build          # Strict TypeScript compilation (tsc)
npm test -- --run      # Run unit test suite (Vitest)
```
