# llm-request-logger

A zero-dependency proxy that sits between Claude Code / Codex and the model API and writes
every LLM call to Markdown, so you can see what the prompt actually looks like: the system prompt,
tool definitions, the full message history and the response.

Needs Node 24+ (it runs the `.ts` files directly).

```sh
npm start            # or: node proxy.ts   (PORT=8787, HOST=127.0.0.1, LOG_DIR=./logs by default)
```

## Point an agent at it

**Claude Code** (subscription login or API key; auth headers pass through unchanged):

```sh
ANTHROPIC_BASE_URL=http://localhost:8787/anthropic claude
```

**Codex, ChatGPT login:**

```sh
codex -c 'model_providers.logger={name="logger",base_url="http://localhost:8787/chatgpt",wire_api="responses",requires_openai_auth=true}' -c model_provider=logger
```

**Codex, `OPENAI_API_KEY`:**

```sh
codex -c 'model_providers.logger={name="logger",base_url="http://localhost:8787/openai",wire_api="responses",env_key="OPENAI_API_KEY"}' -c model_provider=logger
```

| Proxy prefix | Upstream |
|---|---|
| `/anthropic` | `https://api.anthropic.com` |
| `/openai` | `https://api.openai.com/v1` |
| `/chatgpt` | `https://chatgpt.com/backend-api/codex` |

## Output

Only `POST …/messages` and `POST …/responses` are logged. Everything else, such as `count_tokens`
or model lists, is forwarded without being logged. Each logged call writes three files to `logs/`:

- `<time>_<n>_<provider>_<model>.md`: the readable render
- `….request.json`: the decoded request body
- `….response.txt`: the decoded response (the raw SSE stream when streaming)

Prompt text (system prompt, message text, thinking, tool descriptions) is rendered as Markdown
inside a blockquote, so it reads naturally while its headings, lists and fences can't break the
document's structure. HTML-like tags such as `<system-reminder>` are escaped so they stay visible,
and single newlines are kept as line breaks. Tool inputs, tool results and JSON stay in code fences.
Tool definitions are in collapsible `<details>` blocks. The
`authorization`, `x-api-key`, `api-key`, `cookie` and `chatgpt-account-id` headers are redacted in the
Markdown, and headers are never written to the raw files.

## License

MIT
