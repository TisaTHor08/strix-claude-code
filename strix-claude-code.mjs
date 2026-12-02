#!/usr/bin/env node
// strix-claude-code — run Strix (AI penetration testing agents) on your Claude Code subscription.
//
// Strix talks to an OpenAI-compatible API. This adapter exposes /v1/chat/completions on the loopback interface and
// answers every request with the Claude Code CLI already logged in on this machine (`claude -p`), so no API key is
// needed. Usage counts against your Claude plan limits.
//
// How it works: each request becomes one `claude -p` call with Claude Code's own tools and customizations disabled
// (`--safe-mode --tools "" --strict-mcp-config`, empty working directory). The tools Strix declares are described in the
// system prompt; the model calls them with <tool_call>{...}</tool_call> blocks, which the adapter returns as OpenAI
// `tool_calls`. Streaming (SSE) is supported.
//
// Security: loopback only (127.0.0.1 and ::1), bearer token required, bounded request size, bounded concurrency and
// bounded call duration.
//
// Usage:
//   strix-claude-code serve [--port 28790] [--model sonnet] [--parallel 3]
//       Start the adapter and print the environment variables for Strix.
//   strix-claude-code [--model sonnet] [--parallel 3] -- <strix arguments>
//       Start the adapter on a free port, run Strix with the right environment, stop when Strix exits.
//       e.g. strix-claude-code -- -n -t ./my-app -m quick

import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const own = sep >= 0 ? argv.slice(0, sep) : argv;
const strixArgs = sep >= 0 ? argv.slice(sep + 1) : null;
const opt = (name, fallback) => {
  const i = own.indexOf(name);
  return i >= 0 && own[i + 1] ? own[i + 1] : fallback;
};

if (own.includes('-h') || own.includes('--help') || (!strixArgs && !own.includes('serve'))) {
  console.log(`strix-claude-code — run Strix on your Claude Code subscription (no API key)

  strix-claude-code serve [--port 28790] [--model sonnet] [--parallel 3]
  strix-claude-code [--model sonnet] [--parallel 3] -- <strix arguments>

Examples:
  strix-claude-code -- -n -t ./my-app -m quick
  strix-claude-code --model opus -- -t https://staging.example.com

Environment: CLAUDE_BIN (default "claude"), STRIX_BIN (default "strix"), ADAPTER_TOKEN (default: random).`);
  process.exit(strixArgs || own.includes('serve') ? 0 : 1);
}

const PORT = Number(opt('--port', strixArgs ? '0' : '28790'));
const MODEL = opt('--model', process.env.ADAPTER_MODEL ?? 'sonnet');
const PARALLEL = Math.min(8, Math.max(1, Number(opt('--parallel', '3'))));
const TOKEN = process.env.ADAPTER_TOKEN || randomBytes(24).toString('hex');
const CLAUDE = process.env.CLAUDE_BIN || 'claude';
const MAX_BODY = 32 * 1024 * 1024;
const MAX_CALL_MS = 15 * 60 * 1000;
const EMPTY_DIR = mkdtempSync(join(tmpdir(), 'strix-claude-code-'));
const WINDOWS = process.platform === 'win32';

// Start a program without letting a shell split or interpret its arguments (an argument with spaces, such as Strix's
// --instruction, must arrive intact). On Windows an .exe is started directly; an npm .cmd shim needs cmd.exe, so each
// argument is quoted for it.
function launch(name, args, options) {
  if (!WINDOWS) return spawn(name, args, { ...options, shell: false });
  const dirs = (process.env.PATH ?? '').split(delimiter);
  const find = (ext) => {
    if (name.toLowerCase().endsWith(ext) && existsSync(name)) return name;
    for (const d of dirs) {
      const f = join(d, name + ext);
      if (d && existsSync(f)) return f;
    }
    return null;
  };
  const exe = find('.exe');
  if (exe) return spawn(exe, args, { ...options, shell: false });
  const cmd = find('.cmd') ?? find('.bat') ?? name;
  const quote = (a) => `"${String(a).replace(/"/g, '""')}"`;
  return spawn([quote(cmd), ...args.map(quote)].join(' '), [], { ...options, shell: true });
}

// ---------- bounded queue of claude calls ----------
let running = 0;
const waiting = [];
function withSlot(task) {
  return new Promise((resolve, reject) => {
    const start = () => {
      running++;
      task()
        .then(resolve, reject)
        .finally(() => {
          running--;
          waiting.shift()?.();
        });
    };
    running < PARALLEL ? start() : waiting.push(start);
  });
}

// Claude plan usage limits (5-hour window, weekly cap) and transient overloads: instead of failing the scan, the adapter
// holds the request, waits for the reset time announced by Claude Code (or retries every few minutes) and tries again,
// for up to MAX_WAIT_MS. Strix just sees a slow answer (its LLM timeouts are raised accordingly).
const MAX_WAIT_MS = Number(process.env.ADAPTER_MAX_WAIT_HOURS ?? 6) * 3600 * 1000;
// Claude Code wording varies ("hit your limit", "hit your 5-hour limit · resets 2:50am", "out of usage credits").
const LIMIT_RE = /usage limit|limit reached|hit your (?:[\w-]+ )?limit|out of (?:usage )?credits|resets? (?:at )?\d|rate.?limit|too many requests|\b429\b|overloaded|\b529\b/i;

function resetDelay(message) {
  // "...|1764590000" (epoch seconds) or "resets 11:50am" / "resets at 2pm" / "resets 14:30"
  const epoch = /\|(\d{10})\b/.exec(message);
  if (epoch) return Math.max(0, Number(epoch[1]) * 1000 - Date.now()) + 60_000;
  const t = /resets?(?: at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(message);
  if (t) {
    let h = Number(t[1]) % 24;
    const m = Number(t[2] ?? 0);
    if (t[3]) h = (h % 12) + (t[3].toLowerCase() === 'pm' ? 12 : 0);
    const at = new Date();
    at.setHours(h, m, 0, 0);
    if (at.getTime() <= Date.now()) at.setDate(at.getDate() + 1);
    return at.getTime() - Date.now() + 60_000;
  }
  return 5 * 60_000;
}

async function callClaude(system, prompt, model) {
  const start = Date.now();
  for (;;) {
    try {
      return await callClaudeOnce(system, prompt, model);
    } catch (e) {
      if (!LIMIT_RE.test(e.message)) throw e;
      const wait = Math.min(resetDelay(e.message), MAX_WAIT_MS - (Date.now() - start));
      if (wait <= 0) throw e;
      const until = new Date(Date.now() + wait).toLocaleTimeString();
      console.log(`[strix-claude-code] Claude limit reached (${e.message.slice(0, 120)}); waiting until ${until}`);
      await new Promise((ok) => setTimeout(ok, wait));
    }
  }
}

function callClaudeOnce(system, prompt, model) {
  return withSlot(
    () =>
      new Promise((resolve, reject) => {
        // System prompt in a file: Strix's prompt plus tool schemas exceed command-line limits.
        const file = join(EMPTY_DIR, `system-${randomUUID()}.txt`);
        writeFileSync(file, system, 'utf8');
        const args = [
          '-p',
          '--output-format', 'json',
          '--model', model,
          '--safe-mode',
          '--tools', '',
          '--strict-mcp-config',
          '--no-session-persistence',
          '--system-prompt-file', file,
        ];
        const p = launch(CLAUDE, args, { cwd: EMPTY_DIR, windowsHide: true });
        let out = '';
        let err = '';
        const timer = setTimeout(() => p.kill(), MAX_CALL_MS);
        p.stdout.on('data', (d) => (out += d));
        p.stderr.on('data', (d) => (err += d));
        p.on('error', reject);
        p.on('close', (code) => {
          clearTimeout(timer);
          rmSync(file, { force: true });
          try {
            const r = JSON.parse(out);
            if (r.is_error) return reject(new Error(`claude: ${r.result ?? r.subtype}`));
            resolve(r);
          } catch {
            reject(new Error(`claude failed (exit ${code}): ${(err || out).slice(0, 500)}`));
          }
        });
        p.stdin.end(prompt);
      }),
  );
}

// ---------- OpenAI messages -> prompt ----------
const text = (c) =>
  typeof c === 'string'
    ? c
    : Array.isArray(c)
      ? c.map((p) => (p.type === 'text' ? p.text : p.type === 'image_url' ? '[image omitted]' : '')).join('\n')
      : c == null
        ? ''
        : JSON.stringify(c);

function toolProtocol(tools, toolChoice) {
  if (!tools?.length) return '';
  const list = tools
    .filter((t) => t.type === 'function')
    .map((t) => {
      const f = t.function;
      return `### ${f.name}\n${f.description ?? ''}\nParameters (JSON Schema): ${JSON.stringify(f.parameters ?? {})}`;
    })
    .join('\n\n');
  let must = '';
  if (toolChoice === 'required') must = '\nYou MUST call at least one tool in this reply.';
  else if (toolChoice?.function?.name) must = `\nYou MUST call the tool ${toolChoice.function.name}.`;
  return `

# Available tools
You have no built-in tools: you act ONLY through the tools below, which the caller executes.
To call a tool, write one block per call, exactly in this form:
<tool_call>{"name": "tool_name", "arguments": {...}}</tool_call>
Arguments are a valid JSON object matching the schema. You may make several calls in one reply. After your calls, stop:
results come back next turn in <tool_result> blocks. Never invent a result. If no tool is useful, answer normally
without any block.${must}

${list}`;
}

function buildPrompt(body) {
  const systems = [];
  const turns = [];
  for (const m of body.messages ?? []) {
    if (m.role === 'system' || m.role === 'developer') systems.push(text(m.content));
    else if (m.role === 'user') turns.push(`<user>\n${text(m.content)}\n</user>`);
    else if (m.role === 'assistant') {
      const calls = (m.tool_calls ?? [])
        .map((c) => {
          let a = c.function?.arguments ?? '{}';
          try {
            a = JSON.parse(a);
          } catch {
            /* keep as text */
          }
          return `<tool_call>${JSON.stringify({ id: c.id, name: c.function?.name, arguments: a })}</tool_call>`;
        })
        .join('\n');
      turns.push(`<assistant>\n${text(m.content)}${calls ? '\n' + calls : ''}\n</assistant>`);
    } else if (m.role === 'tool') {
      turns.push(`<tool_result id="${m.tool_call_id}">\n${text(m.content)}\n</tool_result>`);
    }
  }
  const system = (systems.join('\n\n') || 'You are a helpful assistant.') + toolProtocol(body.tools, body.tool_choice);
  const prompt = `Here is the conversation so far. Write ONLY the next assistant message (without an <assistant> tag).

${turns.join('\n\n')}`;
  return { system, prompt };
}

function extractCalls(output, known) {
  const calls = [];
  const re = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
  let m;
  while ((m = re.exec(output))) {
    try {
      const j = JSON.parse(m[1]);
      if (!j.name || (known.size && !known.has(j.name))) continue;
      calls.push({
        id: `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        type: 'function',
        function: { name: j.name, arguments: JSON.stringify(j.arguments ?? {}) },
      });
    } catch {
      /* unreadable block: left in the text */
    }
  }
  return { calls, rest: output.replace(re, '').trim() };
}

// ---------- HTTP ----------
function json(res, code, value) {
  const b = JSON.stringify(value);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) });
  res.end(b);
}

async function completion(req, res) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) return json(res, 413, { error: { message: 'request body too large' } });
    chunks.push(c);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return json(res, 400, { error: { message: 'invalid JSON' } });
  }
  const { system, prompt } = buildPrompt(body);
  const model =
    body.model !== 'claude-code' && /^(sonnet|opus|haiku|claude-)/.test(body.model ?? '') ? body.model : MODEL;
  const t0 = Date.now();
  let r;
  try {
    r = await callClaude(system, prompt, model);
  } catch (e) {
    console.error(`[strix-claude-code] error: ${e.message}`);
    return json(res, 502, { error: { message: e.message, type: 'adapter' } });
  }
  const known = new Set((body.tools ?? []).map((t) => t.function?.name).filter(Boolean));
  const { calls, rest } = extractCalls(String(r.result ?? ''), known);
  const u = r.usage ?? {};
  const input = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  const usage = {
    prompt_tokens: input,
    completion_tokens: u.output_tokens ?? 0,
    total_tokens: input + (u.output_tokens ?? 0),
    prompt_tokens_details: { cached_tokens: u.cache_read_input_tokens ?? 0 },
  };
  const finish = calls.length ? 'tool_calls' : 'stop';
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  console.log(
    `[strix-claude-code] ${model} ${((Date.now() - t0) / 1000).toFixed(1)}s, ${usage.total_tokens} tokens, ` +
      `${calls.length} tool call(s), ${running}/${PARALLEL} running, ${waiting.length} queued`,
  );
  const message = { role: 'assistant', content: rest || null, ...(calls.length ? { tool_calls: calls } : {}) };
  if (!body.stream) {
    return json(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model: body.model,
      choices: [{ index: 0, message, finish_reason: finish }],
      usage,
    });
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const chunk = (delta, finish_reason = null) =>
    res.write(
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
    );
  chunk({ role: 'assistant', content: '' });
  if (rest) chunk({ content: rest });
  calls.forEach((c, index) => chunk({ tool_calls: [{ index, ...c }] }));
  chunk({}, finish);
  if (body.stream_options?.include_usage) {
    res.write(
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: body.model, choices: [], usage })}\n\n`,
    );
  }
  res.end('data: [DONE]\n\n');
}

function handle(req, res) {
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, { error: { message: 'bad token' } });
  const path = (req.url ?? '').split('?')[0].replace(/\/+$/, '');
  if (req.method === 'GET' && path.endsWith('/models')) {
    return json(res, 200, {
      object: 'list',
      data: ['claude-code', 'sonnet', 'opus', 'haiku'].map((id) => ({ id, object: 'model', owned_by: 'claude-code' })),
    });
  }
  if (req.method === 'POST' && path.endsWith('/chat/completions')) {
    return completion(req, res).catch((e) => json(res, 500, { error: { message: String(e) } }));
  }
  json(res, 404, { error: { message: `unknown route: ${req.method} ${path}` } });
}

function listen(host, port) {
  return new Promise((resolve) => {
    const s = http.createServer(handle);
    s.requestTimeout = MAX_CALL_MS + 60_000;
    s.on('error', (e) => {
      console.error(`[strix-claude-code] cannot listen on ${host}: ${e.message}`);
      resolve(null);
    });
    s.listen(port, host, () => resolve(s));
  });
}

// Loopback only, IPv4 then IPv6 on the same port (IPv6 skipped if unavailable).
const v4 = await listen('127.0.0.1', PORT);
if (!v4) process.exit(1);
const port = v4.address().port;
const v6 = await listen('::1', port);
const env = {
  STRIX_LLM: 'claude-code',
  STRIX_API_TYPE: 'chat_completions',
  LLM_API_BASE: `http://127.0.0.1:${port}/v1`,
  LLM_API_KEY: TOKEN,
  STRIX_CONTEXT_FALLBACK_TOKENS: '200000',
  // The adapter answers only when Claude has finished, and may hold a request until a usage limit resets.
  LLM_TIMEOUT: String(MAX_WAIT_MS / 1000 + 1800),
  LLM_STREAM_FIRST_EVENT_TIMEOUT: String(MAX_WAIT_MS / 1000 + 1800),
  LLM_STREAM_IDLE_TIMEOUT: String(MAX_WAIT_MS / 1000 + 1800),
  LLM_STREAM_TOTAL_TIMEOUT: String(MAX_WAIT_MS / 1000 + 1800),
};

if (!strixArgs) {
  console.log(`strix-claude-code ready (model ${MODEL}, up to ${PARALLEL} concurrent calls).
Environment for Strix:
${Object.entries(env)
  .map(([k, v]) => `  ${k}=${v}`)
  .join('\n')}`);
} else {
  console.log(`[strix-claude-code] adapter on port ${port} (model ${MODEL}); starting strix ${strixArgs.join(' ')}`);
  const strix = launch(process.env.STRIX_BIN || 'strix', strixArgs, {
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  const stop = (code) => {
    v4.close();
    v6?.close();
    try { rmSync(EMPTY_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { /* still in use: left for the OS temp cleanup */ }
    process.exit(code ?? 1);
  };
  strix.on('error', (e) => {
    console.error(`[strix-claude-code] cannot start strix: ${e.message} (pipx install strix-agent)`);
    stop(1);
  });
  strix.on('exit', stop);
  process.on('SIGINT', () => strix.kill('SIGINT'));
}
