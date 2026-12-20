import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { MIN_SECRET_LENGTH, clearAllRateLimits } from "../app/lib/security";

const ACCESS_SECRET = "z".repeat(MIN_SECRET_LENGTH);
const PARENT_TAG = "aaaaaaaaaaaa";
const CHILD_COUNT = 300;
const realFetch = globalThis.fetch;

type Query = { query: string; params: unknown[] };

let singleNodeWrites = 0;
let transactions: Query[][] = [];

function emptyQueryResult() {
  return { command: "", rowCount: 0, fields: [], rows: [] };
}

const workflowyChildren = [
  ...Array.from({ length: CHILD_COUNT }, (_, index) => ({
    id: `child-${index}`,
    name: `Child ${index}`,
    priority: index,
  })),
  { id: "child-0", name: "Child 0 listed again", priority: 0 },
  { name: "entry without an id" },
];

before(() => {
  process.env.MCP_ACCESS_SECRET = ACCESS_SECRET;
  process.env.WORKFLOWY_API_KEY = "wf-children-refresh-test-key";
  process.env.ADMIN_SECRET = "0".repeat(MIN_SECRET_LENGTH);
  process.env.DATABASE_URL = "postgresql://user:pw@ep-test.neon.tech/neondb";
  delete process.env.ALLOWED_ORIGINS;

  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.hostname.endsWith("neon.tech")) {
      const body = JSON.parse(String(init.body ?? "{}")) as Partial<Query> & { queries?: Query[] };
      if (Array.isArray(body.queries)) {
        transactions.push(body.queries);
        return new Response(
          JSON.stringify({ results: body.queries.map(emptyQueryResult) }),
          { status: 200 },
        );
      }
      if (/(INSERT INTO|DELETE FROM|UPDATE) workflowy_nodes/.test(body.query ?? "")) {
        singleNodeWrites += 1;
      }
      return new Response(JSON.stringify(emptyQueryResult()), { status: 200 });
    }

    if (url.pathname === "/api/llm/doc/edit") {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.pathname === "/api/v1/nodes") {
      return new Response(JSON.stringify({ nodes: workflowyChildren }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  }) as typeof fetch;
});

beforeEach(() => {
  singleNodeWrites = 0;
  transactions = [];
  clearAllRateLimits();
});

after(() => {
  globalThis.fetch = realFetch;
});

describe("cache refresh after edit_doc", () => {
  it("writes a parent's children in one transaction instead of one request per child", async () => {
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
          params: {
            name: "edit_doc",
            arguments: {
              root: PARENT_TAG,
              operations: [{ op: "insert", under: PARENT_TAG, items: [{ n: "New" }] }],
            },
          },
        }),
      }),
    );
    const body = (await response.json()) as {
      result?: { content?: Array<{ text?: string }> };
    };
    const payload = JSON.parse(body.result?.content?.[0]?.text ?? "{}") as {
      success?: boolean;
      cache_refresh?: { parent_targets_refreshed: number; errors: string[] };
    };

    assert.equal(payload.success, true);
    assert.deepEqual(payload.cache_refresh?.errors, []);
    assert.equal(payload.cache_refresh?.parent_targets_refreshed, 1);

    assert.equal(singleNodeWrites, 0);
    assert.equal(transactions.length, 1);

    const [upsert, removeStale, updateCount] = transactions[0];
    const written = JSON.parse(String(upsert.params[2])) as Array<{ id: string; name: string }>;
    assert.match(upsert.query, /INSERT INTO workflowy_nodes/);
    assert.equal(upsert.params[1], PARENT_TAG);
    assert.equal(written.length, CHILD_COUNT);
    assert.equal(written.find((node) => node.id === "child-0")?.name, "Child 0 listed again");

    assert.match(removeStale.query, /DELETE FROM workflowy_nodes/);
    assert.match(updateCount.query, /UPDATE workflowy_nodes/);
  });
});
