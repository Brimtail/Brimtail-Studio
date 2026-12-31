import { expect, it, vi } from "vitest";
import { CallToolRequestSchema, CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

const handlers = vi.hoisted(() => new Map());
vi.mock("@modelcontextprotocol/sdk/server/index.js", () => ({
  Server: class {
    setRequestHandler(schema: unknown, handler: unknown) { handlers.set(schema, handler); }
    async connect() {}
  },
}));

it("returns SDK-valid errors for unreadable or missing results and preserves null", async () => {
  vi.stubEnv("BRIMTAIL_CORE_URL", "http://localhost");
  vi.stubEnv("BRIMTAIL_SESSION_TOKEN", "test");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  try {
    await import("../src/index.js");
    const call = handlers.get(CallToolRequestSchema);
    for (const body of ["truncated", "{}", '{"result":null}']) {
      fetch.mockResolvedValueOnce(new Response(body));
      const reply = CallToolResultSchema.parse(await call({ params: { name: "example" } }));
      if (body.includes("result")) expect(reply.content).toEqual([{ type: "text", text: "null" }]);
      else expect(reply.isError).toBe(true);
    }
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
