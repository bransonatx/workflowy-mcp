import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { MIN_SECRET_LENGTH, clearAllRateLimits } from "../app/lib/security";

const ACCESS_SECRET = "l".repeat(MIN_SECRET_LENGTH);
const WORKFLOWY_KEY = "wf-redaction-test-key";
const NODE_TAG = "aaaaaaaaaaaa";
const ORDINARY_NOTE =
  "Rotate via postgres://app:pw@db.internal/app then switch to bearer authentication";
const realFetch = globalThis.fetch;

before(() => {
  process.env.MCP_ACCESS_SECRET = ACCESS_SECRET;
  process.env.WORKFLOWY_API_KEY = WORKFLOWY_KEY;
  process.env.ADMIN_SECRET = "m".repeat(MIN_SECRET_LENGTH);
  delete process.env.DATABASE_URL;
  delete process.env.ALLOWED_ORIGINS;
  clearAllRateLimits();

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.startsWith("/api/llm/doc/read/")) {
      return new Response(
        JSON.stringify({
          [NODE_TAG]: "Runbook",
          d: ORDINARY_NOTE,
          c: [{ bbbbbbbbbbbb: `server key is ${WORKFLOWY_KEY}` }],
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  }) as typeof fetch;
});

after(() => {
  globalThis.fetch = realFetch;
});

describe("read_doc content", () => {
  it("returns ordinary outline text unchanged and still hides this server's own secrets", async () => {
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
          params: { name: "read_doc", arguments: { node_id: NODE_TAG } },
        }),
      }),
    );
    const body = (await response.json()) as {
      result?: { content?: Array<{ text?: string }> };
    };
    const text = body.result?.content?.[0]?.text ?? "";
    const doc = JSON.parse(text) as { d: string; c: Array<Record<string, string>> };

    assert.equal(doc.d, ORDINARY_NOTE);
    assert.equal(doc.c[0].bbbbbbbbbbbb, "server key is [redacted]");
    assert.equal(text.includes(WORKFLOWY_KEY), false);
  });
});
