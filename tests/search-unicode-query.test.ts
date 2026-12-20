import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { MIN_SECRET_LENGTH, clearAllRateLimits } from "../app/lib/security";

const ACCESS_SECRET = "r".repeat(MIN_SECRET_LENGTH);
const TEXT = 25;
const INT4 = 23;
const BOOL = 16;
const realFetch = globalThis.fetch;

let searchQueries: string[] = [];

function queryResult(query: string, params: unknown[]) {
  if (/COUNT\(\*\)::int AS count/.test(query)) {
    return { command: "SELECT", rowCount: 1, fields: [{ name: "count", dataTypeID: INT4 }], rows: [["1"]] };
  }

  if (/FROM workflowy_sync_meta/.test(query) && params[1] === "last_full_sync") {
    return {
      command: "SELECT",
      rowCount: 1,
      fields: [{ name: "value", dataTypeID: TEXT }],
      rows: [[new Date().toISOString()]],
    };
  }

  if (/websearch_to_tsquery/.test(query)) {
    searchQueries.push(String(params[0]));
    return {
      command: "SELECT",
      rowCount: 1,
      fields: [
        { name: "id", dataTypeID: TEXT },
        { name: "name", dataTypeID: TEXT },
        { name: "completed", dataTypeID: BOOL },
        { name: "children_count", dataTypeID: INT4 },
      ],
      rows: [["00000000-0000-0000-0000-000000000001", String(params[0]), "f", "0"]],
    };
  }

  return { command: "", rowCount: 0, fields: [], rows: [] };
}

before(() => {
  process.env.MCP_ACCESS_SECRET = ACCESS_SECRET;
  process.env.WORKFLOWY_API_KEY = "wf-unicode-search-test-key";
  process.env.ADMIN_SECRET = "s".repeat(MIN_SECRET_LENGTH);
  process.env.DATABASE_URL = "postgresql://user:pw@ep-test.neon.tech/neondb";
  delete process.env.ALLOWED_ORIGINS;

  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!url.hostname.endsWith("neon.tech")) {
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }
    const body = JSON.parse(String(init.body ?? "{}")) as { query?: string; params?: unknown[] };
    return new Response(JSON.stringify(queryResult(body.query ?? "", body.params ?? [])), {
      status: 200,
    });
  }) as typeof fetch;
});

beforeEach(() => {
  searchQueries = [];
  clearAllRateLimits();
});

after(() => {
  globalThis.fetch = realFetch;
});

async function search(query: string): Promise<{ results: Array<{ name: string }>; error?: string }> {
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
        params: { name: "search_nodes", arguments: { query } },
      }),
    }),
  );
  const body = (await response.json()) as {
    result?: { content?: Array<{ text?: string }> };
  };
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}");
}

describe("search_nodes query validation", () => {
  for (const query of ["Привет", "日本語のメモ", "Ελληνικά", "مرحبا"]) {
    it(`sends the non-Latin query ${query} to the database`, async () => {
      const result = await search(query);

      assert.equal(result.error, undefined);
      assert.deepEqual(searchQueries, [query]);
      assert.deepEqual(result.results.map((item) => item.name), [query]);
    });
  }

  it("still rejects a query with no letters or digits without querying", async () => {
    const result = await search("!!! --- ???");

    assert.equal(result.error, "query must contain at least one searchable word");
    assert.deepEqual(searchQueries, []);
  });
});
