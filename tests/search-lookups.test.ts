import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { MIN_SECRET_LENGTH, clearAllRateLimits } from "../app/lib/security";

const ACCESS_SECRET = "x".repeat(MIN_SECRET_LENGTH);
const TEXT = 25;
const INT4 = 23;
const BOOL = 16;
const realFetch = globalThis.fetch;

const ALPHA = "00000000-0000-0000-0000-00000000000a";
const BETA = "00000000-0000-0000-0000-00000000000b";
const GAMMA = "00000000-0000-0000-0000-00000000000c";

let lookups: string[] = [];

function select(fields: Array<[string, number]>, rows: unknown[][]) {
  return {
    command: "SELECT",
    rowCount: rows.length,
    fields: fields.map(([name, dataTypeID]) => ({ name, dataTypeID })),
    rows,
  };
}

function queryResult(query: string, params: unknown[]) {
  if (/COUNT\(\*\)::int AS count/.test(query)) {
    return select([["count", INT4]], [["3"]]);
  }

  if (/FROM workflowy_sync_meta/.test(query) && params[1] === "last_full_sync") {
    return select([["value", TEXT]], [[new Date().toISOString()]]);
  }

  if (/websearch_to_tsquery/.test(query)) {
    return select(
      [["id", TEXT], ["name", TEXT], ["completed", BOOL], ["children_count", INT4]],
      [
        [ALPHA, "Alpha", "f", "2"],
        [BETA, "Beta", "f", "1"],
        [GAMMA, "Gamma", "f", "0"],
      ],
    );
  }

  if (/WITH RECURSIVE path/.test(query)) {
    lookups.push("paths");
    return select(
      [["start_id", TEXT], ["name", TEXT]],
      [
        [ALPHA, "Projects"],
        [ALPHA, "Alpha"],
        [BETA, "Projects"],
        [BETA, ""],
        [BETA, "Beta"],
        [GAMMA, "Gamma"],
      ],
    );
  }

  if (/name,\s+children_count/.test(query)) {
    lookups.push("previews");
    return select(
      [["parent_id", TEXT], ["name", TEXT], ["children_count", INT4]],
      [
        [ALPHA, "Alpha child 1", "0"],
        [ALPHA, "Alpha child 2", "4"],
        [BETA, "Beta child", "0"],
      ],
    );
  }

  return { command: "", rowCount: 0, fields: [], rows: [] };
}

before(() => {
  process.env.MCP_ACCESS_SECRET = ACCESS_SECRET;
  process.env.WORKFLOWY_API_KEY = "wf-search-lookups-test-key";
  process.env.ADMIN_SECRET = "y".repeat(MIN_SECRET_LENGTH);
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
  lookups = [];
  clearAllRateLimits();
});

after(() => {
  globalThis.fetch = realFetch;
});

describe("search_nodes result lookups", () => {
  it("loads paths and child previews for the whole page in two queries", async () => {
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
          params: { name: "search_nodes", arguments: { query: "alpha" } },
        }),
      }),
    );
    const body = (await response.json()) as {
      result?: { content?: Array<{ text?: string }> };
    };
    const payload = JSON.parse(body.result?.content?.[0]?.text ?? "{}") as {
      results: Array<{
        name: string;
        path: string[];
        path_display: string;
        children_preview: Array<{ name: string; children_count: number }>;
      }>;
    };

    assert.deepEqual(lookups.sort(), ["paths", "previews"]);
    assert.deepEqual(
      payload.results.map((result) => [result.name, result.path, result.path_display]),
      [
        ["Alpha", ["Projects", "Alpha"], "Projects > Alpha"],
        ["Beta", ["Projects", "Beta"], "Projects > Beta"],
        ["Gamma", ["Gamma"], "Gamma"],
      ],
    );
    assert.deepEqual(
      payload.results.map((result) => result.children_preview),
      [
        [
          { name: "Alpha child 1", children_count: 0 },
          { name: "Alpha child 2", children_count: 4 },
        ],
        [{ name: "Beta child", children_count: 0 }],
        [],
      ],
    );
  });
});
