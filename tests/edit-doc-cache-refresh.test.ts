import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { MIN_SECRET_LENGTH, clearAllRateLimits } from "../app/lib/security";

const ACCESS_SECRET = "f".repeat(MIN_SECRET_LENGTH);
const PARENT_TAG = "aaaaaaaaaaaa";
const realFetch = globalThis.fetch;

let editRequests = 0;
let childrenRefreshFails = false;
let databaseFails = false;

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function emptyQueryResult() {
  return { command: "", rowCount: 0, fields: [], rows: [] };
}

before(() => {
  process.env.MCP_ACCESS_SECRET = ACCESS_SECRET;
  process.env.WORKFLOWY_API_KEY = "wf-edit-test-key";
  process.env.ADMIN_SECRET = "g".repeat(MIN_SECRET_LENGTH);
  process.env.DATABASE_URL = "postgresql://user:pw@ep-test.neon.tech/neondb";
  delete process.env.ALLOWED_ORIGINS;

  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.hostname.endsWith("neon.tech")) {
      if (databaseFails) {
        return new Response("upstream timeout", { status: 504 });
      }
      const body = JSON.parse(String(init.body ?? "{}")) as { queries?: unknown[] };
      return jsonResponse(
        Array.isArray(body.queries)
          ? { results: body.queries.map(emptyQueryResult) }
          : emptyQueryResult(),
      );
    }

    if (url.pathname === "/api/llm/doc/edit") {
      editRequests += 1;
      return jsonResponse({ ok: true });
    }

    if (url.pathname === "/api/v1/nodes") {
      if (childrenRefreshFails) {
        throw new TypeError("fetch failed");
      }
      return jsonResponse({ nodes: [] });
    }

    return jsonResponse({ error: "not found" }, 404);
  }) as typeof fetch;
});

beforeEach(() => {
  editRequests = 0;
  childrenRefreshFails = false;
  databaseFails = false;
  clearAllRateLimits();
});

after(() => {
  globalThis.fetch = realFetch;
});

async function editDoc(): Promise<{
  isError: boolean;
  payload: {
    success?: boolean;
    cache_refresh?: { stale_marked: boolean; errors: string[] };
  } | null;
  text: string;
}> {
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
            operations: [{ op: "insert", under: PARENT_TAG, items: [{ n: "Buy milk" }] }],
          },
        },
      }),
    }),
  );
  const body = (await response.json()) as {
    error?: unknown;
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  const text = body.result?.content?.[0]?.text ?? "";
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  return { isError: Boolean(body.error || body.result?.isError), payload, text };
}

describe("edit_doc after Workflowy has applied the edit", () => {
  it("reports success with a clean cache refresh when everything is healthy", async () => {
    const result = await editDoc();

    assert.equal(editRequests, 1);
    assert.equal(result.isError, false);
    assert.equal(result.payload?.success, true);
    assert.deepEqual(result.payload?.cache_refresh?.errors, []);
  });

  it("still reports success when the Workflowy cache refresh request fails", async () => {
    childrenRefreshFails = true;
    const result = await editDoc();

    assert.equal(editRequests, 1);
    assert.equal(result.isError, false, result.text);
    assert.equal(result.payload?.success, true);
    assert.deepEqual(result.payload?.cache_refresh?.errors, ["fetch failed"]);
  });

  it("still reports success when the cache database fails", async () => {
    databaseFails = true;
    const result = await editDoc();

    assert.equal(editRequests, 1);
    assert.equal(result.isError, false, result.text);
    assert.equal(result.payload?.success, true);
    assert.equal(result.payload?.cache_refresh?.stale_marked, false);
    assert.equal(result.payload?.cache_refresh?.errors.length, 1);
  });
});
