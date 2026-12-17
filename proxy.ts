// Zero-dependency logging proxy for Claude Code and Codex.
// Forwards everything untouched (streaming included) and writes one Markdown file per LLM call.
//
//   node proxy.ts            (PORT=8787, HOST=127.0.0.1, LOG_DIR=./logs by default)

import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { render, type Capture } from "./render.ts";

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "127.0.0.1"; // localhost only by default; set HOST=0.0.0.0 to expose
const LOG_DIR = path.resolve(process.env.LOG_DIR ?? path.join(import.meta.dirname, "logs"));

// Path prefix on the proxy -> upstream base URL.
const ROUTES: Record<string, { upstream: string; provider: Capture["provider"] }> = {
  "/anthropic": { upstream: "https://api.anthropic.com", provider: "anthropic" }, // Claude Code
  "/openai": { upstream: "https://api.openai.com/v1", provider: "openai" }, // Codex with API key
  "/chatgpt": { upstream: "https://chatgpt.com/backend-api/codex", provider: "openai" }, // Codex with ChatGPT login
};

// Only these endpoints carry a prompt worth logging; everything else is just forwarded.
const LOGGED = /\/(messages|responses)$/;

const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer"];

function decode(buf: Buffer, encoding: string | undefined): Buffer {
  try {
    for (const enc of (encoding ?? "").split(",").map((e) => e.trim().toLowerCase()).reverse()) {
      if (enc === "gzip" || enc === "x-gzip") buf = zlib.gunzipSync(buf);
      else if (enc === "br") buf = zlib.brotliDecompressSync(buf);
      else if (enc === "deflate") buf = zlib.inflateSync(buf);
      else if (enc === "zstd") buf = zlib.zstdDecompressSync(buf);
    }
  } catch (e) {
    console.warn(`  could not decode ${encoding} body: ${(e as Error).message}`);
  }
  return buf;
}

let counter = 0;
function logPaths(model: string, provider: string) {
  const ts = new Date().toISOString().replace(/[:.]/g, "-").replace("Z", "");
  const n = String(++counter).padStart(4, "0");
  const base = path.join(LOG_DIR, `${ts}_${n}_${provider}_${String(model).replace(/[^\w.-]/g, "_")}`);
  return { md: `${base}.md`, req: `${base}.request.json`, res: `${base}.response.txt` };
}

const server = http.createServer((req, res) => {
  const prefix = Object.keys(ROUTES).find((p) => req.url === p || req.url!.startsWith(p + "/") || req.url!.startsWith(p + "?"));
  if (!prefix) {
    res.writeHead(404, { "content-type": "text/plain" }).end(`Unknown route. Use one of: ${Object.keys(ROUTES).join(", ")}\n`);
    return;
  }
  const { upstream, provider } = ROUTES[prefix];
  const target = new URL(upstream + req.url!.slice(prefix.length));
  const startedAt = new Date();

  const reqChunks: Buffer[] = [];
  req.on("data", (c) => reqChunks.push(c));
  req.on("end", () => {
    const reqBody = Buffer.concat(reqChunks);
    const headers = { ...req.headers, host: target.host };
    for (const h of HOP_BY_HOP) delete headers[h];

    const upReq = https.request(target, { method: req.method, headers }, (upRes) => {
      const resHeaders = { ...upRes.headers };
      for (const h of HOP_BY_HOP) delete resHeaders[h];
      res.writeHead(upRes.statusCode ?? 502, resHeaders);

      const resChunks: Buffer[] = [];
      upRes.on("data", (c) => {
        resChunks.push(c);
        res.write(c); // stream through as it arrives
      });
      upRes.on("end", () => {
        res.end();
        const status = upRes.statusCode ?? 0;
        const shouldLog = req.method === "POST" && LOGGED.test(target.pathname);
        console.log(`${shouldLog ? "●" : "·"} ${req.method} ${req.url!.split("?")[0]} → ${status}${shouldLog ? "" : "  (not logged)"}`);
        if (!shouldLog) return;
        try {
          const decodedReq = decode(reqBody, req.headers["content-encoding"] as string).toString("utf8");
          let requestBody: unknown = decodedReq;
          try {
            requestBody = JSON.parse(decodedReq);
          } catch {}
          const responseText = decode(Buffer.concat(resChunks), upRes.headers["content-encoding"] as string).toString("utf8");
          const capture: Capture = {
            provider,
            method: req.method!,
            url: target.toString(),
            status,
            startedAt,
            durationMs: Date.now() - startedAt.getTime(),
            requestHeaders: req.headers,
            requestBody,
            responseText,
          };
          const p = logPaths((requestBody as any)?.model ?? "unknown", provider);
          fs.mkdirSync(LOG_DIR, { recursive: true });
          fs.writeFileSync(p.req, typeof requestBody === "string" ? requestBody : JSON.stringify(requestBody, null, 2));
          fs.writeFileSync(p.res, responseText);
          fs.writeFileSync(p.md, render(capture));
          console.log(`    → ${path.relative(process.cwd(), p.md)}`);
        } catch (e) {
          console.error("  failed to write log:", e);
        }
      });
      upRes.on("error", (e) => res.destroy(e));
    });

    upReq.on("error", (e) => {
      console.error(`✗ ${req.method} ${target}: ${e.message}`);
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end(`proxy error: ${e.message}\n`);
    });
    res.on("close", () => {
      if (!res.writableFinished) upReq.destroy(); // client went away mid-stream
    });
    upReq.end(reqBody);
  });
});

server.listen(PORT, HOST, () => {
  const base = `http://localhost:${PORT}`;
  console.log(`llm-request-logger listening on ${base}, writing to ${LOG_DIR}

Claude Code:
  ANTHROPIC_BASE_URL=${base}/anthropic claude

Codex (ChatGPT login):
  codex -c 'model_providers.logger={name="logger",base_url="${base}/chatgpt",wire_api="responses",requires_openai_auth=true}' -c model_provider=logger

Codex (OPENAI_API_KEY):
  codex -c 'model_providers.logger={name="logger",base_url="${base}/openai",wire_api="responses",env_key="OPENAI_API_KEY"}' -c model_provider=logger
`);
});
