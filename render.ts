// Renders a captured LLM request (+ response) as readable Markdown.
// Supports the Anthropic Messages API (Claude Code) and the OpenAI Responses API (Codex).

type Json = any;

export type Capture = {
  provider: "anthropic" | "openai";
  method: string;
  url: string; // upstream URL
  status: number;
  startedAt: Date;
  durationMs: number;
  requestHeaders: Record<string, string | string[] | undefined>;
  requestBody: Json;
  responseText: string; // decoded response body (SSE stream or JSON)
};

// ---------- helpers ----------

/** Fenced block whose fence is longer than any backtick run inside the text. */
export function fence(text: string, lang = ""): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const f = "`".repeat(longest + 1);
  return `${f}${lang}\n${text}${text.endsWith("\n") ? "" : "\n"}${f}`;
}

const json = (v: unknown) => fence(JSON.stringify(v, null, 2), "json");

const FENCE_LINE = /^\s*(`{3,}|~{3,})(.*)$/;

/** Escape what Markdown would treat as raw HTML (e.g. `<system-reminder>`), leaving inline code spans alone. */
function escapeHtmlOutsideCode(s: string): string {
  const esc = (t: string) => t.replace(/&(?=#?\w+;)/g, "&amp;").replace(/</g, "&lt;");
  let out = "";
  let i = 0;
  const open = /`+/g;
  for (let m; (m = open.exec(s)); ) {
    const close = new RegExp(`(?<!\`)${m[0]}(?!\`)`, "g");
    close.lastIndex = m.index + m[0].length;
    const c = close.exec(s);
    if (!c || /\n[ \t]*\n/.test(s.slice(m.index, c.index))) continue; // unmatched run: literal backticks
    out += esc(s.slice(i, m.index)) + s.slice(m.index, c.index + c[0].length);
    i = open.lastIndex = c.index + c[0].length;
  }
  return out + esc(s.slice(i));
}

/**
 * Prompt text rendered as Markdown (not a code block) so it reads naturally. It sits inside a
 * blockquote, so its headings, lists and even unclosed fences can't spill into the log's structure.
 * HTML-like tags are escaped so they stay visible, and single newlines become hard line breaks.
 */
export function prose(text: string): string {
  if (!text.trim()) return "_(empty)_";
  const lines = text.replace(/\s+$/, "").split(/\r?\n/);
  const out: string[] = [];
  let pending: string[] = []; // run of non-fenced lines, escaped together so multi-line code spans work
  const flush = () => {
    if (pending.length) out.push(...escapeHtmlOutsideCode(pending.join("\n")).split("\n").map((l) => (l.trim() ? `${l}  ` : "")));
    pending = [];
  };
  let fenceOpen: string | undefined;
  for (const line of lines) {
    const m = line.match(FENCE_LINE);
    if (fenceOpen) {
      out.push(line);
      if (m && m[1][0] === fenceOpen[0] && m[1].length >= fenceOpen.length && !m[2].trim()) fenceOpen = undefined;
    } else if (m && !(m[1][0] === "`" && m[2].includes("`"))) {
      flush();
      out.push(line);
      fenceOpen = m[1];
    } else pending.push(line);
  }
  flush();
  return out.map((l) => (l ? `> ${l}` : ">")).join("\n");
}

function tryParse(s: unknown): unknown {
  if (typeof s !== "string") return s;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** Show a string as text, anything else as JSON. */
function textOrJson(v: unknown): string {
  return typeof v === "string" ? fence(v) : json(v);
}

function details(summary: string, body: string): string {
  return `<details>\n<summary>${summary}</summary>\n\n${body}\n\n</details>`;
}

const SECRET_HEADERS = new Set(["authorization", "x-api-key", "api-key", "cookie", "chatgpt-account-id"]);

function headerTable(h: Capture["requestHeaders"]): string {
  const rows = Object.entries(h)
    .filter(([k]) => !["host", "connection", "content-length"].includes(k))
    .map(([k, v]) => {
      const val = SECRET_HEADERS.has(k.toLowerCase()) ? "[redacted]" : Array.isArray(v) ? v.join(", ") : String(v);
      return `| ${k} | ${val.replace(/\|/g, "\\|")} |`;
    });
  return ["| header | value |", "|---|---|", ...rows].join("\n");
}

function cacheNote(block: Json): string {
  return block?.cache_control ? ` _(cache_control: ${JSON.stringify(block.cache_control)})_` : "";
}

/** Parse an SSE stream into {event, data} pairs. */
export function parseSSE(text: string): { event?: string; data: Json }[] {
  const out: { event?: string; data: Json }[] = [];
  for (const chunk of text.split(/\r?\n\r?\n/)) {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length) out.push({ event, data: tryParse(data.join("\n")) });
  }
  return out;
}

// ---------- Anthropic Messages API ----------

function anthropicBlock(b: Json): string {
  if (typeof b === "string") return fence(b);
  const c = cacheNote(b);
  switch (b.type) {
    case "text":
      return `**text**${c}\n\n${prose(b.text)}`;
    case "thinking":
      return `**thinking**${c}\n\n${b.thinking ? prose(b.thinking) : "_(empty — thinking display omitted)_"}`;
    case "redacted_thinking":
      return `**redacted_thinking**${c} _(encrypted)_`;
    case "tool_use":
    case "server_tool_use":
      return `**${b.type}: \`${b.name}\`** \`${b.id}\`${c}\n\n${json(b.input)}`;
    case "tool_result": {
      const err = b.is_error ? " ⚠️ error" : "";
      // Tool output (files, command output) stays fenced; only prompt text is rendered as prose.
      const body = Array.isArray(b.content)
        ? b.content.map((x: Json) => (x?.type === "text" ? fence(x.text) : anthropicBlock(x))).join("\n\n")
        : textOrJson(b.content ?? "");
      return `**tool_result** \`${b.tool_use_id}\`${err}${c}\n\n${body}`;
    }
    case "image":
    case "document":
      return `**${b.type}** _(${b.source?.media_type ?? b.source?.type ?? "?"}, content omitted)_${c}`;
    default:
      return `**${b.type}**${c}\n\n${json(b)}`;
  }
}

function anthropicContent(content: Json): string {
  if (typeof content === "string") return prose(content);
  return (content as Json[]).map(anthropicBlock).join("\n\n");
}

/** Rebuild the assistant message from a streamed (SSE) or plain JSON response. */
export function anthropicResponse(text: string): Json | undefined {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{")) return tryParse(trimmed);
  let msg: Json;
  const partial: Record<number, string> = {};
  for (const { data } of parseSSE(text)) {
    if (!data || typeof data !== "object") continue;
    switch (data.type) {
      case "message_start":
        msg = { ...data.message, content: [] };
        break;
      case "content_block_start":
        msg.content[data.index] = { ...data.content_block };
        break;
      case "content_block_delta": {
        const blk = msg.content[data.index];
        const d = data.delta;
        if (d.type === "text_delta") blk.text = (blk.text ?? "") + d.text;
        else if (d.type === "thinking_delta") blk.thinking = (blk.thinking ?? "") + d.thinking;
        else if (d.type === "input_json_delta") partial[data.index] = (partial[data.index] ?? "") + d.partial_json;
        break;
      }
      case "content_block_stop":
        if (partial[data.index] !== undefined) msg.content[data.index].input = tryParse(partial[data.index] || "{}");
        break;
      case "message_delta":
        Object.assign(msg, data.delta);
        msg.usage = { ...msg.usage, ...data.usage };
        break;
      case "error":
        return data;
    }
  }
  return msg;
}

function renderAnthropic(c: Capture): string {
  const b = c.requestBody;
  const parts: string[] = [];
  const { system, tools, messages, ...params } = b;

  parts.push(`## Parameters\n\n${json(params)}`);

  if (system !== undefined) {
    const sys = typeof system === "string" ? prose(system) : (system as Json[]).map(anthropicBlock).join("\n\n");
    parts.push(`## System prompt\n\n${sys}`);
  }

  if (tools?.length) {
    const list = (tools as Json[])
      .map((t) => {
        const name = t.name ?? t.type;
        const body = [t.description ? prose(t.description) : "", t.input_schema ? `**input_schema**\n\n${json(t.input_schema)}` : "", !t.description && !t.input_schema ? json(t) : ""]
          .filter(Boolean)
          .join("\n\n");
        return details(`<code>${name}</code>${t.defer_loading ? " (deferred)" : ""}`, body);
      })
      .join("\n\n");
    parts.push(`## Tools (${tools.length})\n\n${list}`);
  }

  parts.push(
    `## Messages (${messages?.length ?? 0})\n\n` +
      (messages ?? []).map((m: Json, i: number) => `### [${i}] ${m.role}\n\n${anthropicContent(m.content)}`).join("\n\n"),
  );

  const res = anthropicResponse(c.responseText);
  if (res?.type === "error" || res?.error) {
    parts.push(`## Response (error)\n\n${json(res)}`);
  } else if (res) {
    const { content, ...meta } = res;
    parts.push(`## Response\n\n${json(meta)}\n\n### assistant\n\n${anthropicContent(content ?? [])}`);
  }
  return parts.join("\n\n");
}

// ---------- OpenAI Responses API ----------

function openaiContentPart(p: Json, asProse = true): string {
  const show = asProse ? prose : fence;
  if (typeof p === "string") return show(p);
  switch (p.type) {
    case "input_text":
    case "output_text":
    case "text":
      return show(p.text);
    case "input_image":
      return `_(image omitted)_`;
    default:
      return `**${p.type}**\n\n${json(p)}`;
  }
}

function openaiTool(t: Json): string {
  const name = t.name ?? t.type;
  if (t.type === "namespace" && Array.isArray(t.tools)) {
    const desc = t.description ? prose(t.description) + "\n\n" : "";
    return details(`<code>${name}</code> (namespace, ${t.tools.length} tools)`, desc + openaiTools(t.tools));
  }
  const body = [
    t.description ? prose(t.description) : "",
    t.parameters ? `**parameters**\n\n${json(t.parameters)}` : "",
    t.format ? `**format**\n\n${json(t.format)}` : "",
    !t.description && !t.parameters && !t.format ? json(t) : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return details(`<code>${name}</code> (${t.type})`, body);
}

const openaiTools = (tools: Json[]) => tools.map(openaiTool).join("\n\n");

function openaiItem(it: Json, i?: number): string {
  const idx = i === undefined ? "" : `[${i}] `;
  const type = it.type ?? (it.role ? "message" : "unknown");
  switch (type) {
    case "message": {
      const content = typeof it.content === "string" ? prose(it.content) : (it.content ?? []).map((p: Json) => openaiContentPart(p)).join("\n\n");
      return `### ${idx}${it.role}\n\n${content}`;
    }
    case "function_call":
      return `### ${idx}function_call: \`${it.name}\` \`${it.call_id}\`\n\n${textOrJson(tryParse(it.arguments))}`;
    case "custom_tool_call":
      return `### ${idx}custom_tool_call: \`${it.name}\` \`${it.call_id}\`\n\n${fence(it.input ?? "")}`;
    case "function_call_output":
    case "custom_tool_call_output": {
      const out = Array.isArray(it.output) ? it.output.map((p: Json) => openaiContentPart(p, false)).join("\n\n") : textOrJson(tryParse(it.output));
      return `### ${idx}${type} \`${it.call_id}\`\n\n${out}`;
    }
    case "additional_tools":
      return `### ${idx}additional_tools (${it.role ?? "?"}, ${it.tools?.length ?? 0})\n\n${openaiTools(it.tools ?? [])}`;
    case "reasoning": {
      const summary = (it.summary ?? []).map((s: Json) => s.text).join("\n\n");
      const enc = it.encrypted_content ? `\n\n_(+ encrypted_content, ${it.encrypted_content.length} chars)_` : "";
      return `### ${idx}reasoning\n\n${summary ? prose(summary) : "_(no summary)_"}${enc}`;
    }
    default:
      return `### ${idx}${type}\n\n${json(it)}`;
  }
}

/** Collect output items from a streamed (SSE) or plain JSON Responses API response. */
export function openaiResponse(text: string): Json | undefined {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{")) return tryParse(trimmed);
  let final: Json;
  const done: Json[] = [];
  for (const { data } of parseSSE(text)) {
    if (!data || typeof data !== "object") continue;
    if (data.type === "response.output_item.done") done[data.output_index ?? done.length] = data.item;
    if (["response.completed", "response.incomplete", "response.failed", "response.done"].includes(data.type)) final = data.response;
    if (data.type === "error") return data;
  }
  if (!final && !done.length) return undefined;
  final = final ?? {};
  // Some backends (e.g. the ChatGPT Codex backend) leave `output` empty in the final event.
  if (!final.output?.length) final.output = done.filter(Boolean);
  return final;
}

function renderOpenAI(c: Capture): string {
  const b = c.requestBody;
  const parts: string[] = [];
  const { instructions, tools, input, ...params } = b;

  parts.push(`## Parameters\n\n${json(params)}`);
  if (instructions !== undefined) parts.push(`## Instructions (system prompt)\n\n${prose(instructions)}`);

  if (tools?.length) parts.push(`## Tools (${tools.length})\n\n${openaiTools(tools)}`);

  const items: Json[] = typeof input === "string" ? [{ role: "user", content: input }] : input ?? [];
  parts.push(`## Input (${items.length})\n\n` + items.map((it, i) => openaiItem(it, i)).join("\n\n"));

  const res = openaiResponse(c.responseText);
  if (res?.type === "error" || res?.error) {
    parts.push(`## Response (error)\n\n${json(res)}`);
  } else if (res) {
    const { output, instructions: _i, tools: _t, ...meta } = res;
    parts.push(`## Response\n\n${json(meta)}\n\n` + (output ?? []).map((it: Json) => openaiItem(it)).join("\n\n"));
  }
  return parts.join("\n\n");
}

// ---------- entry ----------

export function render(c: Capture): string {
  const b = c.requestBody;
  const header = [
    `# ${c.provider === "anthropic" ? "Anthropic Messages" : "OpenAI Responses"} request — ${b?.model ?? "?"}`,
    "",
    `- **When:** ${c.startedAt.toISOString()}`,
    `- **Request:** \`${c.method} ${c.url}\``,
    `- **Status:** ${c.status} in ${(c.durationMs / 1000).toFixed(1)} s`,
    "",
    details("Request headers", headerTable(c.requestHeaders)),
  ].join("\n");

  let body: string;
  if (b && typeof b === "object" && c.provider === "anthropic" && "messages" in b) body = renderAnthropic(c);
  else if (b && typeof b === "object" && c.provider === "openai" && "input" in b) body = renderOpenAI(c);
  else body = `## Request body\n\n${json(b)}\n\n## Response\n\n${fence(c.responseText)}`;

  return `${header}\n\n${body}\n`;
}
