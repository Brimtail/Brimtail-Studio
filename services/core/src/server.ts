import { bridgeToolList, callBridge, isBridgeTool } from "./bridges.js";
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import type { StudioEvent } from "@brimtail/shared-types";
import { StudioError } from "./errors.js";
import type { Studio } from "./studio.js";
import { ADMIN } from "./adminApi.js";
import { callTool, agentToolList } from "./agentApi.js";
import { linkedRules } from "./chatImport/links.js";
import { resolveToken } from "./domains/projects.js";

const ALLOWED_ORIGINS = new Set([
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
  "http://localhost:1420",
  "http://127.0.0.1:1420",
]);

// Big enough for a 10 MB chat attachment (base64 adds a third).
const MAX_BODY = 16 * 1024 * 1024;

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function bearer(req: http.IncomingMessage): string | null {
  const h = req.headers.authorization;
  return h?.startsWith("Bearer ") ? h.slice(7).trim() : null;
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new StudioError("invalid", "Request too large", 413));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new StudioError("invalid", "Body is not valid JSON", 400));
      }
    });
    req.on("error", reject);
  });
}

export interface ServerHandle {
  port: number;
  close(): Promise<void>;
}

export function startServer(s: Studio, opts: { adminSecret: string; port: number; host?: string }): Promise<ServerHandle> {
  if (!opts.adminSecret || opts.adminSecret.length < 24) throw new Error("Admin secret must be at least 24 characters");
  const host = opts.host ?? "127.0.0.1";
  if (!["127.0.0.1", "::1", "localhost"].includes(host)) throw new Error("Brimtail Studio only binds to loopback");

  const send = (res: http.ServerResponse, status: number, body: unknown, origin?: string) => {
    const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" };
    if (origin && ALLOWED_ORIGINS.has(origin)) {
      headers["access-control-allow-origin"] = origin;
      headers["vary"] = "origin";
    }
    res.writeHead(status, headers);
    res.end(JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    // Browsers: only our own UI origins. Non-browser clients (MCP shim) send no Origin.
    if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { error: { code: "forbidden", message: "Origin not allowed" } });
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": origin ?? "",
        "access-control-allow-methods": "GET, POST",
        "access-control-allow-headers": "authorization, content-type",
        "access-control-max-age": "600",
      });
      return res.end();
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true, name: "brimtail-studio-core" }, origin);

      if (req.method === "POST" && url.pathname === "/admin/rpc") {
        const tok = bearer(req);
        if (!tok || !safeEqual(tok, opts.adminSecret)) return send(res, 401, { error: { code: "unauthorized", message: "Bad admin secret" } }, origin);
        const body = await readBody(req);
        const fn = ADMIN[body?.method];
        if (!fn) return send(res, 404, { error: { code: "not_found", message: `Unknown method ${body?.method}` } }, origin);
        // Notifications raised by the user's own action go to the bell list only (no pop-up).
        // Only the synchronous part is flagged, so agent calls can't be mislabelled during awaits.
        let pending: unknown;
        s.inUserAction = true;
        try {
          pending = fn(s, body.params ?? {});
        } finally {
          s.inUserAction = false;
        }
        const result = await pending;
        return send(res, 200, { result: result ?? null }, origin);
      }

      // Agent endpoints: reject browser-originated calls outright.
      if (url.pathname.startsWith("/agent/") && origin) return send(res, 403, { error: { code: "forbidden", message: "Agent API is not available to browsers" } });

      if (req.method === "GET" && url.pathname === "/agent/tools") {
        const ctx = resolveToken(s, bearer(req));
        // Plus the Blender/Roblox tools this project has (with your rules applied).
        return send(res, 200, { tools: [...agentToolList(s, ctx.projectId, ctx.sessionId), ...(await bridgeToolList(s, ctx.projectId))], instructions: linkedRules(s, ctx.sessionId) });
      }
      if (req.method === "POST" && url.pathname === "/agent/call") {
        const body = await readBody(req);
        if (typeof body?.name !== "string") return send(res, 400, { error: { code: "invalid", message: "Missing tool name" } });
        const result = isBridgeTool(body.name) ? await callBridge(s, bearer(req), body.name, body.arguments) : await callTool(s, bearer(req), body.name, body.arguments);
        return send(res, 200, { result: result ?? null });
      }
      return send(res, 404, { error: { code: "not_found", message: "No such endpoint" } }, origin);
    } catch (e: any) {
      if (e instanceof StudioError) return send(res, e.status, { error: { code: e.code, message: e.message } }, origin);
      const msg = String(e?.message ?? e);
      if (/constraint|cross-project/i.test(msg)) return send(res, 409, { error: { code: "conflict", message: msg } }, origin);
      console.error("[core] internal error", e);
      return send(res, 500, { error: { code: "internal", message: "Internal error" } }, origin);
    }
  });

  // Live events for the UI. The first message must carry the admin secret.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const clients = new Set<WebSocket>();
  server.on("upgrade", (req, socket, head) => {
    const origin = req.headers.origin;
    if ((origin && !ALLOWED_ORIGINS.has(origin)) || new URL(req.url ?? "/", "http://x").pathname !== "/events") return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      const timer = setTimeout(() => ws.close(4001, "auth timeout"), 5000);
      ws.once("message", (data) => {
        clearTimeout(timer);
        let ok = false;
        try {
          ok = safeEqual(String(JSON.parse(String(data)).auth ?? ""), opts.adminSecret);
        } catch {}
        if (!ok) return ws.close(4001, "unauthorized");
        clients.add(ws);
        ws.send(JSON.stringify({ topic: "ready" }));
        ws.on("close", () => clients.delete(ws));
      });
    });
  });
  const onEvent = (ev: StudioEvent) => {
    const data = JSON.stringify(ev);
    for (const c of clients) if (c.readyState === c.OPEN) c.send(data);
  };
  s.events.on("event", onEvent);

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, host, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : opts.port;
      resolve({
        port,
        close: () =>
          new Promise<void>((r) => {
            s.events.off("event", onEvent);
            for (const c of clients) c.terminate();
            wss.close();
            server.close(() => r());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}
