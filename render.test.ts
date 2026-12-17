import { test } from "node:test";
import assert from "node:assert/strict";
import { fence, prose, parseSSE, anthropicResponse, openaiResponse, render } from "./render.ts";

test("fence is longer than any backtick run inside", () => {
  assert.equal(fence("a ``` b"), "````\na ``` b\n````");
  assert.equal(fence("x", "json"), "```json\nx\n```");
});

test("prose quotes text, escapes tags, keeps inline code", () => {
  const out = prose("# Title\n<system-reminder>hi</system-reminder> `<b>`");
  assert.equal(out, "> # Title  \n> &lt;system-reminder>hi&lt;/system-reminder> `<b>`  ");
  assert.equal(prose("   "), "_(empty)_");
});

test("prose leaves fenced blocks unescaped", () => {
  assert.equal(prose("```\n<a>\n```"), "> ```\n> <a>\n> ```");
});

test("parseSSE joins multi-line data and parses JSON", () => {
  assert.deepEqual(parseSSE('event: x\ndata: {"a":\ndata: 1}\n\ndata: plain\n\n'), [
    { event: "x", data: { a: 1 } },
    { event: undefined, data: "plain" },
  ]);
});

test("anthropicResponse rebuilds a streamed message", () => {
  const ev = (o: object) => `event: e\ndata: ${JSON.stringify(o)}\n\n`;
  const sse = [
    ev({ type: "message_start", message: { id: "m", role: "assistant", usage: { input_tokens: 5 } } }),
    ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } }),
    ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } }),
    ev({ type: "content_block_stop", index: 0 }),
    ev({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t", name: "Bash", input: {} } }),
    ev({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"cmd":' } }),
    ev({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"ls"}' } }),
    ev({ type: "content_block_stop", index: 1 }),
    ev({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } }),
  ].join("");
  const msg = anthropicResponse(sse);
  assert.equal(msg.content[0].text, "Hello");
  assert.deepEqual(msg.content[1].input, { cmd: "ls" });
  assert.equal(msg.stop_reason, "tool_use");
  assert.deepEqual(msg.usage, { input_tokens: 5, output_tokens: 3 });
});

test("openaiResponse falls back to output_item.done items", () => {
  const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] };
  const sse =
    `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n` +
    `data: ${JSON.stringify({ type: "response.completed", response: { id: "r", output: [] } })}\n\n`;
  assert.deepEqual(openaiResponse(sse), { id: "r", output: [item] });
});

test("render redacts secret headers", () => {
  const md = render({
    provider: "anthropic",
    method: "POST",
    url: "https://api.anthropic.com/v1/messages",
    status: 200,
    startedAt: new Date(0),
    durationMs: 1000,
    requestHeaders: { "x-api-key": "sk-secret", authorization: "Bearer secret", "user-agent": "test" },
    requestBody: { model: "m", messages: [{ role: "user", content: "hello" }] },
    responseText: "{}",
  });
  assert.ok(!md.includes("secret"));
  assert.ok(md.includes("| x-api-key | [redacted] |"));
  assert.ok(md.includes("### [0] user\n\n> hello"));
});
