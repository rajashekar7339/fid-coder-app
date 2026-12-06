# Fid Coder

Fid Coder is a Windows desktop app for local AI agents. Each agent chats through GitHub Copilot, uses tools for files, spreadsheets, shell, git, Jira, Confluence, and a local browser, and can run saved routines once or repeatedly while the app is open. A routine does not run after Fid Coder closes, and a missed slot is not caught up. Messages can carry local file uploads and line ranges referenced from the read-only workspace browser. Ask mode gives an agent a read-only set of tools: workspace reads, git, spreadsheets, and Confluence reads for code questions, or Jira reads and page reading for Browser &amp; Jira agents. Agent mode can append to or replace a Confluence page after an approval and a current-version check. Agents, transcripts, file checkpoints, connections, and settings stay on this machine.

## Requirements

- Windows 11
- Node.js 22 or newer (the current test run uses Node 24)
- npm
- GitHub Copilot signed in on this machine (Settings → Copilot in the app)

## Run the app

```powershell
npm install
npm run dev
```

`npm run dev` builds the main and preload processes, starts Vite on `127.0.0.1:5173`, and launches Electron. Set `FID_CODER_DEVTOOLS=1` to open DevTools, or `FID_CODER_USER_DATA=<folder>` to run against an isolated profile.

`build:node` clears `dist` first. Without that, compiled files from an older source layout (`dist/main/ipc.js`) shadow the current modules (`dist/main/ipc/index.js`) and Electron runs old handlers.

## Scripts

| Command | What it does |
|---|---|
| `npm run clean` | Delete `dist` |
| `npm run dev` | Build main/preload, start Vite, and launch Electron |
| `npm run build` | Build main, preload, and renderer |
| `npm start` | Launch Electron against the Vite dev server on port 5173 |
| `npm run typecheck` | Type-check all three programs |
| `npm test` | Unit and integration tests |
| `npm run test:unit` | Fast tests against source files |
| `npm run test:integration` | Tests against compiled `dist` output; builds first |
| `npm run test:features` | Live Electron harness for the changes card and panel, file/turn revert, rules, and the context inspector. Needs Copilot sign-in and runs against a temporary profile. |
| `npm run test:modes` | Live Electron harness for Tools × Mode. Creates an agent, switches it to Agent mode, proves a real turn edits a file, then proves Ask mode makes no changes. Also checks every Tools × Mode combination against a dummy repo. Needs Copilot. |
| `npm run test:changes` | Deterministic Electron harness for the edited-files card, Workspace panel, changed list, lazy file tree, citation bridge, automatic active-file context, pinned multi-file references, local attachments, Markdown/HTML/image previews, file revert, and turn revert. Seeds its own workspace and checkpoint data. |
| `npm run test:skills` | Deterministic Electron harness for Ask mode, starters, the project map, the in-place citation view, navigator references, the lazy workspace tree, clean diagram labels, full-screen diagrams, the Skills library, command menu, and help screenshots. |
| `npm run test:system-map` | Deterministic Electron harness for the System map dialog: repo health, partial symbol search, callers, searchable From/To pickers, a cross-repo path, a source-only flow, impact, `/system`, and the Agent Desk entry point. Seeds its own two-repo graph. |
| `npm run test:system-graph-live` | Live Copilot harness for the System map. Indexes a git-backed copy of the five-repo `reference_projects/trading-system` fixture, creates a read-only agent on `orders-api`, asks two turns about callers and cross-repo REST paths, then checks the dialog's five-repo list, Search, Path, and Impact views. Use `FID_WATCH_MS=1500` to watch. Needs Copilot. |
| `npm run test:skills-reuse` | Live harness for using a skill once and reloading it on a later turn. Needs Copilot and two turns. |
| `npm run test:map` | Live harness for building the read-only project map and reopening its cache. Needs Copilot and one turn. |
| `npm run test:enhance` | Live harness for Enhance Prompt: one real rewrite, Undo, skips, and no-send checks. Needs Copilot. |
| `npm run test:queue` | Deterministic Electron harness for the queued-message panel: visible row actions, edit, cancel, Send next, and Clear. |
| `npm run test:queue-live` | Live harness for queueing during a turn, auto-drain, Send now, and keeping the remaining queue. Needs Copilot. |
| `npm run test:message-actions` | Deterministic Electron harness for editing and deleting user messages: inline editor, routine read-only, delete confirmation, and later turns kept. |
| `npm run test:message-actions-live` | Live harness for editing a message with rewind and rerun, then deleting the edited turn. Needs Copilot. |
| `npm run test:native-live` | Live harness for `table_read` and Confluence read/update. Uses a temp CSV and a local fake Confluence server; needs Copilot. Set `FID_WATCH_MS=1500` to watch the steps. |
| `npm run test:datadog-browser-live` | Live harness for the Datadog Analyst with **no API keys**. Opens a local fake Datadog page in the real headed browser, captures its JSON log response, reads a temp workspace, and reports the root cause. Needs Copilot. Set `FID_WATCH_MS=1500` to watch the browser and the app. |
| `npm run dist:win` | Build the portable Windows app into `release/` |

## Project layout

```text
src/
  main/       Electron lifecycle, IPC, SQLite, Copilot sessions, scheduler
  preload/    Sandboxed bridge exposed as window.fid
  renderer/   React UI
  shared/     Types, channels, API contract, and pure helpers
  tools/      Copilot tool implementations
```

`AGENTS.md` has the detailed folder map and the rules for adding a tool, IPC handler, screen, or database method.

## Contributing

Read `CONTRIBUTING.md` before starting a feature. It covers the review-first loop, layer checklist, UI rules, help docs, and test levels.

## Data

The app stores its SQLite database at `%USERPROFILE%\.fid_coder_app\fid-coder.sqlite`. Browser profiles, checkpoints, and generated files live under the same user data directory. Set `FID_CODER_USER_DATA` to use a different folder.

## Documentation

- `docs/guide/` — end-user guide
- `docs/features.md` — feature backlog, with shipped items marked DONE
- `docs/memory.md` — how an agent's transcript, rolling summary, and saved facts work
- `docs/build-exe.md` — packaging notes
- `docs/archive/` — original POC planning notes, kept for history
- `AGENTS.md` — repository conventions and where new code belongs
