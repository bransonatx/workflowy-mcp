import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { MIN_SECRET_LENGTH, clearAllRateLimits } from "../app/lib/security";

const ACCESS_SECRET = "p".repeat(MIN_SECRET_LENGTH);
const realFetch = globalThis.fetch;

let exportBody: unknown = { nodes: [] };
let cacheReplacements = 0;

function emptyQueryResult() {
  return { command: "", rowCount: 0, fields: [], rows: [] };
}

before(() => {
  process.env.MCP_ACCESS_SECRET = ACCESS_SECRET;
  process.env.WORKFLOWY_API_KEY = "wf-export-shape-test-key";
  process.env.ADMIN_SECRET = "q".repeat(MIN_SECRET_LENGTH);
  process.env.DATABASE_URL = "postgresql://user:pw@ep-test.neon.tech/neondb";
  delete process.env.ALLOWED_ORIGINS;

  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.hostname.endsWith("neon.tech")) {
      const body = JSON.parse(String(init.body ?? "{}")) as {
        query?: string;
        queries?: Array<{ query: string }>;
      };
      if (Array.isArray(body.queries)) {
        if (body.queries.some((item) => /DELETE FROM workflowy_nodes/.test(item.query))) {
          cacheReplacements += 1;
        }
        return new Response(
          JSON.stringify({ results: body.queries.map(emptyQueryResult) }),
          { status: 200 },
        );
      }
      // A write that asks for its row back gets one, as Postgres would return.
      if (/RETURNING value/.test(body.query ?? "")) {
        return new Response(
          JSON.stringify({
            command: "INSERT",
            rowCount: 1,
            fields: [{ name: "value", dataTypeID: 25 }],
            rows: [["written"]],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify(emptyQueryResult()), { status: 200 });
    }

    if (url.pathname === "/api/v1/nodes-export") {
      return new Response(JSON.stringify(exportBody), { status: 200 });
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  }) as typeof fetch;
});

beforeEach(() => {
  cacheReplacements = 0;
  clearAllRateLimits();
});

after(() => {
  globalThis.fetch = realFetch;
});

async function syncNodes(): Promise<{ success?: boolean; nodes_synced?: number; error?: string }> {
  const { handleMcpRequest } = await import("../app/api/[transport]/route");
  const response = await handleMcpRequest(
    new Request("https://workflowy.example/api/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${ACCESS_SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sync_nodes", arguments: {} },
      }),
    }),
  );
  const body = (await response.json()) as {
    result?: { content?: Array<{ text?: string }> };
  };
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}");
}

describe("sync_nodes export validation", () => {
  it("keeps the cache when a 200 response has no nodes array", async () => {
    exportBody = { message: "temporarily unavailable" };
    const result = await syncNodes();

    assert.equal(result.success, false);
    assert.match(result.error ?? "", /unexpected response/);
    assert.equal(cacheReplacements, 0);
  });

  it("still replaces the cache for a valid export, including an empty outline", async () => {
    exportBody = { nodes: [] };
    const result = await syncNodes();

    assert.equal(result.success, true);
    assert.equal(result.nodes_synced, 0);
    assert.equal(cacheReplacements, 1);
  });
});
