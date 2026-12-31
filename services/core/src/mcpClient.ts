// A small MCP client over stdio (newline-delimited JSON-RPC), used to run the Blender and Roblox
// MCP servers from Brimtail and call their tools on the agents' behalf.
import { spawn, type ChildProcess } from "node:child_process";

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: any;
  annotations?: Record<string, unknown>;
}

export interface McpContent {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  [k: string]: unknown;
}

export interface McpCallResult {
  content: McpContent[];
  isError?: boolean;
  structuredContent?: unknown;
}

export class McpClient {
  private proc: ChildProcess | null = null;
  private buf = "";
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private stderrTail: string[] = [];
  closed = false;
  serverInfo: { name?: string; version?: string } = {};

  constructor(
    private command: string,
    private args: string[],
    private opts: { env?: NodeJS.ProcessEnv; cwd?: string; onExit?: (code: number | null) => void; onSpawn?: (pid: number) => void } = {},
  ) {}

  get pid() {
    return this.proc?.pid ?? null;
  }

  /** Recent lines the server wrote to stderr (for error messages). */
  get stderr() {
    return this.stderrTail.join("\n");
  }

  async start(timeoutMs = 30_000) {
    const p = spawn(this.command, this.args, { env: this.opts.env ?? process.env, cwd: this.opts.cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.proc = p;
    if (p.pid) this.opts.onSpawn?.(p.pid);
    p.stdout!.setEncoding("utf8");
    p.stdout!.on("data", (chunk: string) => this.onData(chunk));
    p.stderr!.setEncoding("utf8");
    p.stderr!.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/).filter(Boolean)) {
        this.stderrTail.push(line.slice(0, 500));
        if (this.stderrTail.length > 30) this.stderrTail.shift();
      }
    });
    p.on("error", (e) => this.fail(e));
    p.on("exit", (code) => {
      this.fail(new Error(`The server stopped (exit ${code ?? "?"}). ${this.stderrTail.slice(-3).join(" ")}`.trim()));
      this.opts.onExit?.(code);
    });
    const init = await this.request(
      "initialize",
      { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "brimtail-studio", version: "0.1.0" } },
      timeoutMs,
    );
    this.serverInfo = init?.serverInfo ?? {};
    this.notify("notifications/initialized", {});
    return init;
  }

  async listTools(timeoutMs = 30_000): Promise<McpTool[]> {
    const out: McpTool[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const r = await this.request("tools/list", cursor ? { cursor } : {}, timeoutMs);
      out.push(...(r?.tools ?? []));
      cursor = r?.nextCursor;
      if (!cursor) break;
    }
    return out;
  }

  callTool(name: string, args: Record<string, unknown>, timeoutMs = 120_000): Promise<McpCallResult> {
    return this.request("tools/call", { name, arguments: args }, timeoutMs);
  }

  close() {
    this.closed = true;
    try {
      this.proc?.stdin?.end();
    } catch {}
    try {
      this.proc?.kill();
    } catch {}
    this.fail(new Error("Closed"));
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<any> {
    if (this.closed || !this.proc?.stdin?.writable) return Promise.reject(new Error("The server isn't running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`No answer to ${method} within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc!.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  private notify(method: string, params: unknown) {
    try {
      this.proc?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    } catch {}
  }

  private onData(chunk: string) {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // not JSON-RPC (a stray log line)
      }
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message ?? "Server error"));
        else p.resolve(msg.result);
      } else if (msg.id !== undefined && msg.method) {
        // A request from the server (e.g. roots/list, sampling): we support none of them.
        try {
          this.proc?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Not supported by Brimtail" } }) + "\n");
        } catch {}
      }
    }
  }

  private fail(e: Error) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(e);
      this.pending.delete(id);
    }
    this.closed = true;
  }
}
