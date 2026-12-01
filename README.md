# strix-claude-code — run Strix with Claude Code (no API key)

**Use your Claude Code subscription (Claude Pro / Max) as the LLM provider for [Strix](https://github.com/usestrix/strix),
the open-source AI penetration testing agents.** No Anthropic API key, no OpenAI key, no per-token billing: Strix runs
on the Claude Code CLI already logged in on your machine.

> Unofficial community adapter. Not affiliated with, endorsed by or maintained by the Strix project or Anthropic.

```bash
pipx install strix-agent                     # Strix
npm install -g @anthropic-ai/claude-code     # Claude Code, then run `claude` once to log in
npx github:TisaTHor08/strix-claude-code -- -n -t ./my-app -m quick
```

That's it: the adapter starts on a free local port, runs Strix with the right environment, and stops when Strix exits.

## Why

Strix is one of the most capable open-source AI pentesting tools (autonomous agents that find **and validate**
vulnerabilities with real proofs of concept). It needs an LLM, and a full scan burns millions of tokens: on a pay-per-token
API key that gets expensive fast. If you already pay for Claude Code, this adapter lets Strix use it.

## How it works

```
Strix ──(OpenAI chat completions API)──▶ strix-claude-code ──(claude -p)──▶ Claude Code (your subscription)
       ◀──────── tool_calls / text ─────                    ◀── JSON ──────
```

- Exposes an **OpenAI-compatible** `/v1/chat/completions` endpoint (streaming and non-streaming) and `/v1/models`.
- Each request becomes one headless `claude -p` call, with Claude Code's own tools, MCP servers, `CLAUDE.md`, hooks and
  plugins **disabled** (`--safe-mode --tools "" --strict-mcp-config`, empty working directory): Claude only *thinks*;
  every action goes through Strix's sandboxed tools.
- Strix's function tools are described in the system prompt; Claude answers with `<tool_call>{…}</tool_call>` blocks
  that the adapter converts into standard OpenAI `tool_calls`. Strix sees an ordinary OpenAI-compatible model.
- Zero dependencies: a single Node.js file (Node 18+).

## Usage

### One command (recommended)

```bash
strix-claude-code [--model sonnet|opus|haiku] [--parallel 3] -- <any strix arguments>

strix-claude-code -- -n -t ./my-app -m quick                       # white-box scan of a local folder
strix-claude-code --model opus -- -t http://localhost:3000         # black-box scan of a local app
strix-claude-code -- -n -t https://github.com/org/repo --max-turns 200
```

### Standalone server

```bash
strix-claude-code serve --port 28790 --model sonnet
# prints:
#   STRIX_LLM=claude-code
#   STRIX_API_TYPE=chat_completions
#   LLM_API_BASE=http://127.0.0.1:28790/v1
#   LLM_API_KEY=<random token>
```

Export those variables and run `strix` as usual. The same endpoint works with any OpenAI-compatible client that supports
function calling (OpenAI Agents SDK, LiteLLM, LangChain…).

### Options

| Option | Default | Meaning |
|---|---|---|
| `--model` | `sonnet` | Claude model used by Claude Code (`sonnet`, `opus`, `haiku` or a full model id) |
| `--parallel` | `3` | Maximum concurrent `claude` processes (Strix runs several agents at once) |
| `--port` | `28790` (`serve`) / random | Listening port |
| `CLAUDE_BIN` | `claude` | Path to the Claude Code CLI |
| `STRIX_BIN` | `strix` | Path to the Strix CLI |
| `ADAPTER_TOKEN` | random | Bearer token required by the adapter |

## Security

- Listens on **loopback only** (`127.0.0.1` and `::1`), never on the network.
- Every request needs the bearer token (random per run), so other local processes can't use your subscription.
- Bounded request size (32 MB), bounded concurrency, 15-minute cap per call.
- Claude Code runs with no tools of its own in an empty temporary directory: it cannot read or modify your files.

**Only test systems you own or are explicitly authorized to test.**

## Limits

- Tool calling is emulated through the prompt (Claude is very reliable at it, but it is not the native API).
- Each request re-sends the conversation to `claude -p`; Claude Code's prompt caching keeps this efficient, but long
  scans consume your plan's usage limits like any heavy Claude Code session.
- **Usage limits don't kill the scan**: when Claude Code reports that a limit is reached, the adapter holds the request,
  waits for the announced reset time (or retries every 5 minutes) and carries on, for up to 6 hours
  (`ADAPTER_MAX_WAIT_HOURS`). Strix's LLM timeouts are raised to match.
- No image input (images are replaced by a placeholder).
- Check that your use complies with [Anthropic's terms](https://www.anthropic.com/legal) for your plan. You are
  responsible for how you use your subscription.

## FAQ

**Can Strix use Claude Code / my Claude subscription?** Not natively: Strix needs an API key from an LLM provider. This
adapter bridges it to the Claude Code CLI.

**Does it work with Claude Pro and Claude Max?** Yes, with any plan that includes Claude Code. Usage counts against
that plan's limits.

**Which model should I use?** `sonnet` is a good default for speed and usage; `opus` for deep scans.

**Windows / macOS / Linux?** All three (tested on Windows 11 with Strix 1.8 and Claude Code 2.1).

## License

Public domain ([The Unlicense](https://unlicense.org)). Do whatever you want with it: copy, modify, sell, relicense,
no attribution required.

Provided "as is", without warranty of any kind. The authors accept no liability for any use of this software, including
how you use your Claude subscription and what you scan with Strix. You alone are responsible for complying with
Anthropic's terms, the Strix license and the law, and for obtaining authorization before testing any system.
