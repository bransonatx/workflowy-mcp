import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { MIN_SECRET_LENGTH, clearAllRateLimits } from "../app/lib/security";

const ACCESS_SECRET = "v".repeat(MIN_SECRET_LENGTH);
const TEXT = 25;
const realFetch = globalThis.fetch;

let exportRequests = 0;
let claimHeld = false;

function emptyQueryResult() {
  return { command: "", rowCount: 0, fields: [], rows: [] };
}

// Stands in for Postgres on the one statement that matters here: the
// conditional upsert that claims the export slot returns a row to the first
// caller only. The real statement is exercised against Postgres in the PR notes.
function queryResult(query: string, params: unknown[]) {
  if (/INSERT INTO workflowy_sync_meta/.test(query) && /RETURNING/.test(query)) {
    if (claimHeld) {
      return emptyQueryResult();
    }
    claimHeld = true;
    return {
      command: "INSERT",
      rowCount: 1,
      fields: [{ name: "value", dataTypeID: TEXT }],
      rows: [[String(params[1])]],
    };
  }
  return emptyQueryResult();
}

before(() => {
  process.env.MCP_ACCESS_SECRET = ACCESS_SECRET;
  process.env.WORKFLOWY_API_KEY = "wf-sync-claim-test-key";
  process.env.ADMIN_SECRET = "w".repeat(MIN_SECRET_LENGTH);
  process.env.DATABASE_URL = "postgresql://user:pw@ep-test.neon.tech/neondb";
  delete process.env.ALLOWED_ORIGINS;

  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.hostname.endsWith("neon.tech")) {
      const body = JSON.parse(String(init.body ?? "{}")) as {
        query?: string;
        params?: unknown[];
        queries?: unknown[];
      };
      return new Response(
        JSON.stringify(
          Array.isArray(body.queries)
            ? { results: body.queries.map(emptyQueryResult) }
            : queryResult(body.query ?? "", body.params ?? []),
        ),
        { status: 200 },
      );
    }

    if (url.pathname === "/api/v1/nodes-export") {
      exportRequests += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return new Response(JSON.stringify({ nodes: [{ id: "node-1", name: "Root" }] }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  }) as typeof fetch;
});

beforeEach(() => {
  exportRequests = 0;
  claimHeld = false;
  clearAllRateLimits();
});

after(() => {
  globalThis.fetch = realFetch;
});

async function syncNodes(): Promise<{ success?: boolean; error?: string }> {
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

describe("full sync start", () => {
  it("lets only one of two simultaneous syncs call the Workflowy export", async () => {
    const results = await Promise.all([syncNodes(), syncNodes()]);

    assert.equal(exportRequests, 1);
    assert.deepEqual(results.map((result) => result.success).sort(), [false, true]);
    assert.equal(
      results.find((result) => !result.success)?.error,
      "Sync already in progress.",
    );
  });

  it("still runs a single sync", async () => {
    const result = await syncNodes();

    assert.equal(exportRequests, 1);
    assert.equal(result.success, true);
  });
});
