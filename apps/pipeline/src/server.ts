/**
 * HTTP transport for the kernel: JSON routes, a Server-Sent Events stream, and the static web UI.
 * Uses only node:http. Every mutating route passes a same-origin check.
 */

import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import type { ChatTurn, Kernel, Logger } from "@haunted/kernel";
import { INCIDENTS, type Incident, type PipelineSimulator } from "./simulator.js";

export interface ServerDeps {
  kernel: Kernel;
  sim: PipelineSimulator;
  logger: Logger;
  publicDir: string;
  info: { llmModel: string | null; speechModel: string | null; thresholds: unknown; pollIntervalMs: number };
  /** Extra allowed browser origins, e.g. a public URL. The server's own host is always allowed. */
  allowedOrigins?: readonly string[];
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".webm": "video/webm",
};

const MAX_BODY = 16 * 1024;

export function createPipelineServer(d: ServerDeps): Server {
  const clients = new Set<ServerResponse>();
  d.kernel.on((event) => {
    // Frames also carry the simulator's run details, which the kernel does not model.
    const payload = event.type === "frame" ? { ...event, view: d.sim.view() } : event;
    const data = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of clients) res.write(data);
  });
  const askLimit = windowLimiter(15, 10 * 60_000);
  const speechLimit = windowLimiter(60, 10 * 60_000);

  return createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      d.logger.error("request failed", { url: req.url, err });
      if (!res.headersSent) send(res, 500, { error: "The ghost stumbled in the dark. Try again." });
      else res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://local");
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (method !== "GET" && method !== "HEAD" && !originAllowed(req, d.allowedOrigins ?? [])) {
      d.logger.warn("rejected cross-origin request", { origin: req.headers.origin, path });
      return send(res, 403, { error: "Unknown spirits may not knock here." });
    }

    if (method === "GET" && path === "/api/state") {
      return send(res, 200, {
        ...d.kernel.state(),
        info: d.info,
        view: d.sim.view(),
        pipelines: d.sim.pipelines(),
        runners: d.sim.runners(),
        incidents: INCIDENTS,
        activeIncidents: d.sim.activeIncidents(),
      });
    }

    if (method === "GET" && path === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.write(": the ghost is listening\n\n");
      clients.add(res);
      const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
      req.on("close", () => {
        clearInterval(ping);
        clients.delete(res);
      });
      return;
    }

    if (method === "POST" && path === "/api/ask") {
      if (!askLimit(clientKey(req))) return send(res, 429, { error: "The ghost needs rest. Ask again in a few minutes." });
      const body = await readJson(req);
      const question = typeof body?.question === "string" ? body.question.trim() : "";
      if (question.length < 1 || question.length > 2000) return send(res, 400, { error: "Ask a question of 1 to 2000 characters." });
      return send(res, 200, await d.kernel.ask(question, parseHistory(body?.history)));
    }

    const proposal = /^\/api\/proposals\/([\w-]{1,64})\/(confirm|cancel)$/.exec(path);
    if (method === "POST" && proposal) {
      const [, id, verb] = proposal as unknown as [string, string, string];
      const out = verb === "confirm" ? await d.kernel.confirm(id) : d.kernel.cancel(id);
      return send(res, out.ok ? 200 : 409, out);
    }

    const speech = /^\/api\/speech\/([\w-]{1,64})$/.exec(path);
    if (method === "GET" && speech) {
      if (!d.kernel.hasSpeech) return send(res, 404, { error: "No voice is configured." });
      if (!speechLimit(clientKey(req))) return send(res, 429, { error: "The ghost's voice is spent for now." });
      const audio = await d.kernel.speak(speech[1] as string);
      if (audio === undefined) return send(res, 404, { error: "The ghost never said that." });
      res.writeHead(200, { "Content-Type": audio.mimeType, "Content-Length": audio.audio.length, "Cache-Control": "private, max-age=3600" });
      res.end(audio.audio);
      return;
    }

    if (path === "/api/incidents") {
      if (method === "POST") {
        const body = await readJson(req);
        const type = body?.type as Incident;
        if (!Object.hasOwn(INCIDENTS, type)) return send(res, 400, { error: "Unknown incident." });
        try {
          d.sim.stage(type, typeof body?.target === "string" ? body.target : undefined);
        } catch (err) {
          return send(res, 400, { error: err instanceof Error ? err.message : "Could not stage incident." });
        }
        await d.kernel.tick();
        return send(res, 200, { activeIncidents: d.sim.activeIncidents() });
      }
      if (method === "DELETE") {
        d.sim.reset();
        await d.kernel.tick();
        return send(res, 200, { activeIncidents: d.sim.activeIncidents() });
      }
    }

    if (method === "GET" && !path.startsWith("/api/")) return serveStatic(res, d.publicDir, path);
    return send(res, 404, { error: "Nothing haunts this path." });
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

async function serveStatic(res: ServerResponse, dir: string, path: string): Promise<void> {
  const rel = normalize(path === "/" ? "/index.html" : path).replace(/^([/\\])+/, "");
  if (rel.startsWith("..")) return send(res, 404, { error: "Nothing haunts this path." });
  try {
    const data = await readFile(join(dir, rel));
    res.writeHead(200, { "Content-Type": MIME[extname(rel)] ?? "application/octet-stream" });
    res.end(data);
  } catch {
    send(res, 404, { error: "Nothing haunts this path." });
  }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk as Buffer);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function parseHistory(raw: unknown): ChatTurn[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((t): t is ChatTurn => typeof t === "object" && t !== null && (t.role === "user" || t.role === "ghost") && typeof t.text === "string")
    .slice(-10)
    .map((t) => ({ role: t.role, text: t.text.slice(0, 2000) }));
}

/** Requests without an Origin header (curl) are allowed; browsers must match the Host or the allow list. */
function originAllowed(req: IncomingMessage, extra: readonly string[]): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (extra.includes(origin)) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function clientKey(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? "unknown";
}

/** Fixed-window counter per key. */
function windowLimiter(max: number, windowMs: number): (key: string) => boolean {
  const hits = new Map<string, { start: number; count: number }>();
  return (key) => {
    const now = Date.now();
    const h = hits.get(key);
    if (h === undefined || now - h.start >= windowMs) {
      if (hits.size > 10_000) hits.clear();
      hits.set(key, { start: now, count: 1 });
      return true;
    }
    h.count++;
    return h.count <= max;
  };
}
