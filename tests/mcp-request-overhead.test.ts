import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { MIN_SECRET_LENGTH, clearAllRateLimits } from "../app/lib/security";

const ACCESS_SECRET = "j".repeat(MIN_SECRET_LENGTH);
const INSTRUCTIONS_TAG = "aaaaaaaaaaaa";
const TEXT = 25;
const JSONB = 3802;
const realFetch = globalThis.fetch;

let databaseRequests: string[] = [];
let workflowyRequests: string[] = [];

function queryResult(query: string) {
  if (/SELECT name, node_id\s+FROM workflowy_bookmarks/.test(query)) {
    return {
      command: "SELECT",
      rowCount: 1,
      fields: [
        { name: "name", dataTypeID: TEXT },
        { name: "node_id", dataTypeID: TEXT },
      ],
      rows: [["ai_instructions", INSTRUCTIONS_TAG]],
    };
  }

  if (/FROM workflowy_mcp_settings/.test(query)) {
    return {
      command: "SELECT",
      rowCount: 1,
      fields: [
        { name: "server_instructions", dataTypeID: TEXT },
        { name: "tool_descriptions", dataTypeID: JSONB },
      ],
      rows: [[null, JSON.stringify({ read_doc: "CUSTOM READ DESCRIPTION" })]],
    };
  }

  return { command: "", rowCount: 0, fields: [], rows: [] };
}

before(() => {
  process.env.MCP_ACCESS_SECRET = ACCESS_SECRET;
  process.env.WORKFLOWY_API_KEY = "wf-overhead-test-key";
  process.env.ADMIN_SECRET = "k".repeat(MIN_SECRET_LENGTH);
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
        databaseRequests.push("transaction");
        return new Response(
          JSON.stringify({ results: body.queries.map((item) => queryResult(item.query)) }),
          { status: 200 },
        );
      }
      const query = body.query ?? "";
      // Table setup runs once per process, so it is not per-request overhead.
      if (!/^\s*CREATE (TABLE|INDEX)/.test(query)) {
        databaseRequests.push(query.trim().split(/\s+/).slice(0, 4).join(" "));
      }
      return new Response(JSON.stringify(queryResult(query)), { status: 200 });
    }

    workflowyRequests.push(`${init.method ?? "GET"} ${url.pathname}`);
    if (url.pathname.startsWith("/api/llm/doc/read/")) {
      return new Response(
        JSON.stringify({ [INSTRUCTIONS_TAG]: "AI Instructions", c: [{ bbbbbbbbbbbb: "Always answer in haiku" }] }),
        { status: 200 },
      );
    }
    if (url.pathname === "/api/v1/targets") {
      return new Response(JSON.stringify({ targets: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  }) as typeof fetch;
});

beforeEach(() => {
  clearAllRateLimits();
});

after(() => {
  globalThis.fetch = realFetch;
});

async function mcp(method: string, params: unknown = {}): Promise<{ result?: any; error?: unknown }> {
  const { handleMcpRequest } = await import("../app/api/[transport]/route");
  databaseRequests = [];
  workflowyRequests = [];
  const response = await handleMcpRequest(
    new Request("https://workflowy.example/api/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${ACCESS_SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  assert.equal(response.status, 200);
  return (await response.json()) as { result?: any; error?: unknown };
}

const INITIALIZE_PARAMS = {
  protocolVersion: "2025-03-26",
  capabilities: {},
  clientInfo: { name: "overhead-test", version: "0.0.0" },
};

describe("per-request overhead", () => {
  it("ping does not read settings, bookmarks, or the ai_instructions node", async () => {
    await mcp("initialize", INITIALIZE_PARAMS);
    const body = await mcp("ping");

    assert.deepEqual(body.result, {});
    assert.deepEqual(workflowyRequests, []);
    assert.deepEqual(databaseRequests, []);
  });

  it("a tool call makes only its own Workflowy request and one log insert", async () => {
    const body = await mcp("tools/call", { name: "get_targets", arguments: {} });

    assert.equal(Boolean(body.result?.isError), false);
    assert.deepEqual(workflowyRequests, ["GET /api/v1/targets"]);
    assert.deepEqual(databaseRequests, ["INSERT INTO workflowy_mcp_logs ("]);
  });

  it("initialize still returns the user's ai_instructions and reads the node once", async () => {
    const body = await mcp("initialize", INITIALIZE_PARAMS);

    assert.match(body.result?.instructions ?? "", /Always answer in haiku/);
    assert.deepEqual(workflowyRequests, [`GET /api/llm/doc/read/${INSTRUCTIONS_TAG}/`]);
  });

  it("tools/list still applies saved tool descriptions without calling Workflowy", async () => {
    const body = await mcp("tools/list");
    const readDoc = (body.result?.tools ?? []).find(
      (tool: { name: string }) => tool.name === "read_doc",
    );

    assert.equal(readDoc?.description, "CUSTOM READ DESCRIPTION");
    assert.deepEqual(workflowyRequests, []);
  });
});
