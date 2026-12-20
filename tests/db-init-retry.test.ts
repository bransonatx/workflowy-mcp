import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { MIN_SECRET_LENGTH, clearAllRateLimits } from "../app/lib/security";

const ACCESS_SECRET = "h".repeat(MIN_SECRET_LENGTH);
const ADMIN_SECRET = "i".repeat(MIN_SECRET_LENGTH);
const realFetch = globalThis.fetch;

let databaseDown = false;
let databaseRequests = 0;

function emptyQueryResult() {
  return { command: "", rowCount: 0, fields: [], rows: [] };
}

before(() => {
  process.env.MCP_ACCESS_SECRET = ACCESS_SECRET;
  process.env.WORKFLOWY_API_KEY = "wf-db-init-test-key";
  process.env.ADMIN_SECRET = ADMIN_SECRET;
  process.env.DATABASE_URL = "postgresql://user:pw@ep-test.neon.tech/neondb";
  delete process.env.ALLOWED_ORIGINS;

  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!url.hostname.endsWith("neon.tech")) {
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }

    databaseRequests += 1;
    if (databaseDown) {
      return new Response("compute is starting", { status: 503 });
    }

    const body = JSON.parse(String(init.body ?? "{}")) as { queries?: unknown[] };
    return new Response(
      JSON.stringify(
        Array.isArray(body.queries)
          ? { results: body.queries.map(emptyQueryResult) }
          : emptyQueryResult(),
      ),
      { status: 200 },
    );
  }) as typeof fetch;
});

beforeEach(() => {
  databaseRequests = 0;
  databaseDown = false;
  clearAllRateLimits();
});

after(() => {
  globalThis.fetch = realFetch;
});

async function cacheStatus(): Promise<{ isError: boolean; text: string }> {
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
        params: { name: "cache_status", arguments: {} },
      }),
    }),
  );
  const body = (await response.json()) as {
    error?: unknown;
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  return {
    isError: Boolean(body.error || body.result?.isError),
    text: body.result?.content?.[0]?.text ?? "",
  };
}

async function adminCookie(): Promise<string> {
  const { POST } = await import("../app/api/admin/login/route");
  const response = await POST(
    new NextRequest("https://workflowy.example/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: ADMIN_SECRET }),
    }),
  );
  assert.equal(response.status, 200);
  return (response.headers.get("set-cookie") ?? "").split(";")[0];
}

describe("database setup after a transient failure", () => {
  it("MCP tools recover on the next call instead of replaying the first error", async () => {
    databaseDown = true;
    const during = await cacheStatus();
    assert.equal(during.isError, true);

    databaseDown = false;
    databaseRequests = 0;
    const afterRecovery = await cacheStatus();

    assert.equal(afterRecovery.isError, false, afterRecovery.text);
    assert.ok(databaseRequests > 0, "the database was never contacted again");
    assert.match(afterRecovery.text, /"node_count": 0/);
  });

  it("admin logs recover on the next request", async () => {
    const { GET } = await import("../app/api/admin/logs/route");
    const cookie = await adminCookie();
    const request = () =>
      new NextRequest("https://workflowy.example/api/admin/logs", { headers: { cookie } });

    databaseDown = true;
    assert.equal((await GET(request())).status, 503);
    databaseDown = false;
    assert.equal((await GET(request())).status, 200);
  });

  it("admin settings recover on the next request", async () => {
    const { GET } = await import("../app/api/admin/settings/route");
    const cookie = await adminCookie();
    const request = () =>
      new NextRequest("https://workflowy.example/api/admin/settings", { headers: { cookie } });

    databaseDown = true;
    assert.equal((await GET(request())).status, 503);
    databaseDown = false;
    assert.equal((await GET(request())).status, 200);
  });
});
