# Akaire (赤入れ)

An Obsidian plugin that runs your notes through the AI provider you choose and shows the feedback inline. The name comes from 赤入れ, the red-pen marks Japanese editors leave on a manuscript.

I wanted a writing reviewer that lives inside Obsidian instead of a separate tab or chat window. Open a note, run a command, read comments next to the paragraphs they apply to.

## What it does

- Sends a note (or just the paragraphs you have changed since the last review) to the selected LLM provider.
- Renders comments in a sidebar, anchored to the paragraph each one is about.
- Answers questions about the open note from the sidebar's question box, with or without running a review first.
- Runs a bundled set of textlint rules in parallel and lists the lint results alongside the AI comments.
- Stores review sessions in the note's frontmatter so reopening the file keeps the comments visible.

## Supported LLM providers

- Claude Code CLI
- Codex CLI
- Ollama
- ChatGPT (sign in with your ChatGPT account, no CLI needed)

Choose the provider and model in Obsidian's Akaire settings. Claude Code and Codex reuse their existing CLI authentication. For Ollama, configure its API URL and optional HTTP headers, then run the connection test to load models already pulled on that server. Custom headers can be used for Cloudflare Access service-token authentication.

### ChatGPT

Select "ChatGPT" as the provider, then choose "Continue with ChatGPT" in the settings. Akaire opens your browser to sign in to ChatGPT, and reviews and chat then run on your ChatGPT plan. Use "再取得" (refresh) in the "Model list" row to load the models your plan offers, and "使用量を管理" (manage usage, also shown in the sidebar) to open ChatGPT's usage settings. Usage is consumed from your ChatGPT plan, and when the plan or the app's limit is reached, the sidebar says so and links to those settings. "サインアウト" (sign out) removes the sign-in from this device and revokes the token.

Signing in with ChatGPT is a preview feature from OpenAI. Its behavior and availability can change, and not every ChatGPT account is eligible.

## Requirements

- Obsidian 1.13.0 or newer. Desktop only, because the plugin shells out to a CLI and listens on a local port while you sign in to ChatGPT.
- The CLI for the selected remote provider: [Claude Code](https://docs.claude.com/en/docs/claude-code/overview) or [Codex](https://developers.openai.com/codex/cli/).
- For Ollama, a running local server and a pulled model.
- For ChatGPT, a ChatGPT account and a web browser for signing in. The Codex CLI is not required.

### Accounts and payment

Akaire itself is free and needs no account of its own. The provider you choose may need one:

- Claude Code: an Anthropic account that the Claude Code CLI is signed in to, with a paid Claude plan or API billing.
- Codex: an OpenAI account that the Codex CLI is signed in to, with a ChatGPT plan or API billing.
- ChatGPT: a ChatGPT account. Reviews and chat consume your plan's usage, and not every plan or account is eligible.
- Ollama: no account. A model running on your own server costs nothing.

Check each provider's own pricing for what your plan includes.

Akaire includes its default textlint engine and rules, so textlint does not need to be installed separately. If the note has a `.textlintrc` in one of its parent directories, Akaire uses the external `textlint` CLI for that custom configuration. When that CLI is not installed, Akaire falls back to the bundled rules and shows an `npm install -g` command for `textlint` and the rules named in the `.textlintrc`.

## Installation

Install Akaire from the Obsidian community plugin browser:

1. Open Settings, Community plugins, and select Browse.
2. Search for "Akaire" and select Install.
3. Select Enable.

To install it manually instead:

1. Build the plugin (see [Development](#development)) or grab `manifest.json`, `main.js`, and `styles.css` from a [release](https://github.com/asonas/obsidian-akaire/releases).
2. Copy those three files into `<your-vault>/.obsidian/plugins/akaire/`.
3. Enable Akaire in Settings, Community plugins.

## Usage

Open a note and run one of these from the command palette (the commands are listed under "Akaire" in the palette):

- `Review whole note` reviews the entire note.
- `Review changed paragraphs` reviews only the paragraphs that changed since the last review.
- `Open sidebar` shows the comment sidebar.

You can give the selected LLM per-note instructions in the frontmatter:

```yaml
---
editor_prompt: "Blog tone, です・ます調, annotate jargon"
---
```

If you drop a `.editor.md` file inside a directory, its contents are appended to the prompt for every note under that directory. Set `editor_prompt_inherit: false` in a note's frontmatter to opt out of that inheritance.

## Per-note state

Comment anchors are stored under `.editor-state/` at the root of your vault. Add it to your vault's `.gitignore` if you sync the vault with git.

## Network use

Akaire sends the reviewed note, or the note you ask a question about, through the selected provider. Claude Code and Codex are spawned as subprocesses and communicate with their configured remote services. Ollama requests are sent to the configured base URL, which defaults to `http://localhost:11434`. Custom Ollama headers are stored using Obsidian SecretStorage and are included in both connection tests and chat requests. The bundled textlint integration runs entirely locally.

With the ChatGPT provider, Akaire talks to two hosts:

- `auth.openai.com` for signing in, refreshing and revoking tokens, and fetching the key set that verifies the sign-in.
- `api.openai.com` for the model list and for reviews and chat. The reviewed note, or the note you ask a question about, is sent here. Akaire sets `store: false` on these requests and resends the conversation each turn instead of relying on server-side state.

While you sign in, Akaire runs a temporary HTTP listener on `127.0.0.1` (port 1455, or another free port if that one is busy) to receive the browser's redirect. It only answers `GET /auth/callback`, and it is closed as soon as the redirect arrives, after five minutes, when you cancel, or when the plugin unloads. The sign-in tokens are stored per device in Obsidian SecretStorage. They are not written to the plugin's `data.json`, so they are not synced with your vault, and they are never logged or shown.

Claude Code and Codex authentication is handled by the selected CLI. For Ollama, Akaire stores and sends only the custom headers entered in its settings. Akaire does not include telemetry or an auto-update mechanism.

## Local system access

The Obsidian community directory flags capabilities that Akaire uses by design. They are required for the plugin to function, and what they are used for is described below.

- **Shell execution (`child_process`)**: Akaire spawns the selected Claude Code or Codex CLI and, for a vault-owned custom configuration, the `textlint` CLI. No shell is involved. The note body is passed through stdin rather than interpolated into a command.
- **Direct filesystem access (`fs`)**: Akaire uses the Node.js filesystem API to locate installed CLI executables on `PATH`, detect project-local `.textlintrc(.json)` files, read their rule names to suggest an install command when the `textlint` CLI is missing, and read the current note for the bundled textlint fallback. The configuration files and note are limited to the vault tree, while executable candidates can be outside the vault. Akaire does not write files through the Node.js filesystem API; per-note anchor state and inherited `.editor.md` files are handled through the Obsidian vault adapter.
- **Local HTTP listener (`http`)**: only while you sign in to ChatGPT, Akaire listens on `127.0.0.1` to receive the sign-in redirect, as described under Network use.

## Development

```bash
npm install
npm run dev      # esbuild in watch mode
npm test         # vitest
npm run build    # production build into dist/
```

The source layout:

- `src/core/`: prompt resolution, provider and textlint runners, anchor storage, the review session.
- `src/editor/`: CodeMirror anchor matching and decoration.
- `src/ui/`: sidebar view and comment cards.
- `src/util/`: paragraph hashing, vault filesystem helpers, JSON extraction.

The fixtures under `test/fixtures/` simulate the Claude Code CLI so the runner can be tested without calling the real binary.

## License

MIT. See [LICENSE](LICENSE).
