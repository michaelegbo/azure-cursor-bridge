# Router Bridge

A desktop app for Windows, macOS and Linux that puts your **Claude subscription** and your **ChatGPT plan** behind a standard OpenAI-compatible API, so Cursor, Codex and any other OpenAI client can use them. Each install is independent: you sign in to your own Claude and ChatGPT accounts and, if you want a permanent URL, connect your own Cloudflare account. (Formerly Azure Cursor Bridge; Azure is no longer used.)

## Download

Get the installer for your computer from the [latest release](https://github.com/michaelegbo/azure-cursor-bridge/releases/latest):

| System | File |
| --- | --- |
| Windows 10/11 | `Router-Bridge-<version>-win-x64.exe` |
| macOS, Apple Silicon (M1 and later) | `Router-Bridge-<version>-mac-arm64.dmg` |
| macOS, Intel | `Router-Bridge-<version>-mac-x64.dmg` |
| Linux | `Router-Bridge-<version>-linux-x86_64.AppImage`, or `Router-Bridge-<version>-linux-amd64.deb` for Debian/Ubuntu |

The installers are not code-signed yet, so the first launch needs one extra click:

- **Windows**: if SmartScreen says "Windows protected your PC", choose **More info → Run anyway**. Installing over an older Azure Cursor Bridge keeps its data, keys and URL.
- **macOS**: drag Router Bridge to Applications. If macOS says it can't check the app or that it is damaged, open **System Settings → Privacy & Security** and click **Open Anyway**, or run `xattr -dr com.apple.quarantine "/Applications/Router Bridge.app"` once in Terminal.
- **Linux**: `chmod +x Router-Bridge-*.AppImage` and run it (Ubuntu 22.04 and later may need `sudo apt install libfuse2t64`), or install the `.deb` with `sudo apt install ./Router-Bridge-*.deb`.

You also need the tool for each plan you want to use: [Claude Code](https://claude.com/claude-code) for Claude, and the [Codex app or CLI](https://openai.com/codex/) for ChatGPT. The app finds them by itself and links to them if they are missing.

## Getting started

1. Install and open Router Bridge. It creates your owner API key and starts on this computer at `http://127.0.0.1:17834/v1`, with a temporary public URL.
2. **Accounts**: sign in to Claude, ChatGPT or both.
3. **Settings → Public URL → Connect Cloudflare** (optional, for a URL that never changes): sign in to your Cloudflare account in the browser, pick one of your domains, and Router Bridge creates the tunnel and a hostname such as `router-bridge.yourdomain.com` for you. You need a free Cloudflare account with a domain on it. You can also paste a tunnel token you made yourself, keep the temporary URL, or turn the public URL off.
4. In Cursor: **Settings → Models**, override the OpenAI base URL with yours and paste your API key, then add models such as `bridge-claude-opus` or `bridge-chatgpt-astra`. **Overview → Copy setup for Cursor** copies everything you need. The Docs page in the app covers Codex and other clients.

Keep the computer on while you use the bridge: requests run on your own plans, on your own machine.

## Models

- `bridge-claude-fable` / `-opus` / `-sonnet` / `-haiku`: Claude Fable 5.2, Opus 5.6, Sonnet 5.6 and Haiku 5.5 on your Claude subscription, through Claude Code.
- `bridge-chatgpt-astra` / `-sol` / `-terra` / `-luna`: the newest model of each GPT family in your ChatGPT plan (now GPT-6.3 Astra, 6.2 Sol, 6.1 Terra, 6 Luna), through Codex (owner key only). They follow your plan's own model list, so new models need no update.
- Every other model your ChatGPT plan lists, for example `bridge-chatgpt-6-2-astra`.
- Your own entries on the **Models** tab, to pin a specific version.
- Reasoning effort: a default per model in the app, client settings honoured, and suffixed names such as `bridge-claude-opus-max` or `bridge-chatgpt-sol-high`.

The bridge accepts Chat Completions and stateless Responses requests, including streaming, image inputs, tool calls and tool results. It does not run tools itself: the client does. Unknown models fail closed, with no fallback. Full conversation history must be sent; `previous_response_id` is rejected.

## Features

- **Overview**: your endpoint, a setup checklist, your accounts, models and keys at a glance, and recent requests.
- **Accounts**: the exact signed-in Claude and ChatGPT account and plan. Sign in to another plan once (for example personal next to Team) and switch between them; extra plans never sign Claude Code or the Codex app out. **Sign out** stops the bridge using a plan, and can sign Claude Code or Codex itself out too if you choose.
- **Access keys**: the owner key works with every model. Give other people a temporary key that ends after the time you choose (an hour to 30 days, or a date) and is then deleted, or a guest key with no end. Show any key in full, turn keys off and on, or copy ready-to-send setup details. Guest and temporary keys use the Claude models only.
- **Public URL**: Connect Cloudflare (your account, your domain, created for you), a tunnel token you paste, a temporary trycloudflare URL with no account, or off. Disconnect at any time, optionally deleting the tunnel and its DNS record from your Cloudflare account. Router Bridge keeps its Cloudflare sign-in to itself and never touches your other tunnels or your own `cloudflared` setup.
- **Prompt optimizer**: off / mild / medium / aggressive. The request's own model reads an outline of the client's instructions and tools next to your latest message and leaves out what this request doesn't need (skill catalogs, integration docs, unrelated tools). It removes whole sections only, never the conversation, and any failure sends the request unchanged.
- **Bloat remover**: trims old tool output and history that clients resend every turn; the deepest level also summarizes the early conversation.
- **Requests**: every request with its client, model, tokens and a breakdown (instructions vs conversation, cache hits), plus the tokens-per-minute queue.
- **Codex switch** (Windows): adds the bridge's Claude models to the local Codex app, or restores your OpenAI setup.
- **Settings**: port, start at sign-in, CLI locations, history limits, and the local database with clear and reset for each part.

## How it works

- `electron/`: the desktop app. `runtime.mjs` runs the proxy and the tunnel, `cloudflare-connect.mjs` the Connect Cloudflare flow, and `secrets.mjs` keeps keys and tokens encrypted with the system keychain (DPAPI on Windows, Keychain on macOS, libsecret on Linux).
- `src/`: the proxy server, run on Electron's bundled Node (nothing else to install). `optimizer.mjs` is the prompt optimizer, `bloat.mjs` the bloat remover, `models.mjs` the model registry, and `db.mjs` the embedded SQLite database.
- `cloudflared` ships inside the installer.
- Data lives in `%LOCALAPPDATA%\CodexCursorProxy` (Windows), `~/Library/Application Support/CodexCursorProxy` (macOS) or `~/.config/CodexCursorProxy` (Linux).

## Build from source

```
npm ci
npm test
npm run vendor        # downloads cloudflared for this platform
npm run dist:win      # or dist:mac / dist:linux, on that system
```

Pushing a `v*` tag builds all three systems in GitHub Actions (`.github/workflows/build.yml`) and attaches the installers to the release.
