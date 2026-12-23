import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { MIN_SECRET_LENGTH, clearAllRateLimits } from "../app/lib/security";

const ACCESS_SECRET = "k".repeat(MIN_SECRET_LENGTH);
const NODE_A = "aaaaaaaaaaaa";
const NODE_B = "bbbbbbbbbbbb";
const NODE_C = "cccccccccccc";
const realFetch = globalThis.fetch;

let cache = new Map<string, string | null>();
let recursiveDeletes = 0;
let listedChildren: string[] | null = null;

const STATEMENT_TIMEOUT = "canceling statement due to statement timeout";

function rows(fields: string[], values: unknown[][]) {
  return {
    command: "SELECT",
    rowCount: values.length,
    fields: fields.map((name) => ({ name, dataTypeID: 25 })),
    rows: values,
  };
}

// Evaluates the recursive descendant walk the way Postgres does: UNION ALL
// keeps every row it produces, so a parent cycle feeds itself forever and
// Postgres only stops when the statement is cancelled.
function evaluateRecursiveDelete(query: string, seeds: string[]): string | null {
  recursiveDeletes += 1;
  const keepDuplicates = /UNION ALL/.test(query);
  let working = seeds.filter((id) => cache.has(id));
  const found = new Set<string>(working);
  let produced = working.length;

  while (working.length > 0) {
    const next: string[] = [];
    for (const parentId of working) {
      for (const [id, parent] of cache) {
        if (parent === parentId && (keepDuplicates || !found.has(id))) {
          found.add(id);
          next.push(id);
        }
      }
    }
    produced += next.length;
    if (produced > 10_000) {
      return STATEMENT_TIMEOUT;
    }
    working = next;
  }

  for (const id of found) {
    cache.delete(id);
  }
  return null;
}

function staleChildSeeds(params: unknown[]): string[] {
  const parentId = params[1] === null ? null : String(params[1]);
  const listed = new Set((params[2] as string[] | undefined) ?? []);
  return [...cache].filter(([id, parent]) => parent === parentId && !listed.has(id)).map(([id]) => id);
}

function runQuery(query: string, params: unknown[]): string | null {
  if (/WITH RECURSIVE descendants/.test(query)) {
    const seeds = /id <> ALL/.test(query) ? staleChildSeeds(params) : [String(params[1])];
    return evaluateRecursiveDelete(query, seeds);
  }
  return null;
}

before(() => {
  process.env.MCP_ACCESS_SECRET = ACCESS_SECRET;
  process.env.WORKFLOWY_API_KEY = "wf-cycle-test-key";
  process.env.ADMIN_SECRET = "l".repeat(MIN_SECRET_LENGTH);
  process.env.DATABASE_URL = "postgresql://user:pw@ep-test.neon.tech/neondb";
  delete process.env.ALLOWED_ORIGINS;

  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.hostname.endsWith("neon.tech")) {
      const body = JSON.parse(String(init.body ?? "{}")) as {
        query?: string;
        params?: unknown[];
        queries?: Array<{ query: string; params?: unknown[] }>;
      };
      const query = body.query ?? "";
      const params = body.params ?? [];

      if (Array.isArray(body.queries)) {
        for (const item of body.queries) {
          const error = runQuery(item.query, item.params ?? []);
          if (error) {
            return new Response(JSON.stringify({ message: error }), { status: 400 });
          }
        }
        return new Response(
          JSON.stringify({ results: body.queries.map(() => rows([], [])) }),
          { status: 200 },
        );
      }
      if (/WITH RECURSIVE descendants/.test(query)) {
        const error = runQuery(query, params);
        return error
          ? new Response(JSON.stringify({ message: error }), { status: 400 })
          : new Response(JSON.stringify({ ...rows([], []), command: "DELETE" }), { status: 200 });
      }
      if (/SELECT parent_id\s+FROM workflowy_nodes/.test(query)) {
        const id = String(params[1]);
        return new Response(
          JSON.stringify(rows(["parent_id"], cache.has(id) ? [[cache.get(id)]] : [])),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify(rows([], [])), { status: 200 });
    }

    if (url.pathname === "/api/llm/doc/edit") {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.pathname === "/api/v1/nodes") {
      if (!listedChildren) {
        return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
      }
      return new Response(
        JSON.stringify({ nodes: listedChildren.map((id) => ({ id, name: id })) }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  }) as typeof fetch;
});

beforeEach(() => {
  recursiveDeletes = 0;
  listedChildren = null;
  clearAllRateLimits();
});

after(() => {
  globalThis.fetch = realFetch;
});

async function deleteNode(ref: string): Promise<{
  isError: boolean;
  payload: { success?: boolean; cache_refresh?: { errors?: string[] }; message?: string };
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
          arguments: { root: NODE_B, operations: [{ op: "delete", ref }] },
        },
      }),
    }),
  );
  const body = (await response.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  const text = body.result?.content?.[0]?.text ?? "{}";
  let payload = {};
  try {
    payload = JSON.parse(text);
  } catch {
    payload = { message: text };
  }
  return { isError: Boolean(body.result?.isError), payload };
}

describe("edit_doc cache delete", () => {
  it("finishes when the cached parents form a cycle", async () => {
    // A move refresh writes A under B while the cache still has B under A.
    cache = new Map([
      [NODE_A, NODE_B],
      [NODE_B, NODE_A],
      [NODE_C, null],
    ]);

    const result = await deleteNode(NODE_A);

    assert.equal(recursiveDeletes, 1);
    assert.equal(result.isError, false, result.payload.message);
    assert.equal(result.payload.success, true);
    assert.deepEqual([...cache.keys()], [NODE_C]);
  });

  it("finishes when a parent's children refresh drops a child caught in a cycle", async () => {
    cache = new Map([
      [NODE_A, NODE_B],
      [NODE_B, NODE_A],
      [NODE_C, null],
    ]);
    listedChildren = [];

    const result = await deleteNode(NODE_A);

    assert.equal(result.payload.success, true);
    assert.deepEqual(result.payload.cache_refresh?.errors, []);
    assert.deepEqual([...cache.keys()], [NODE_C]);
  });

  it("still removes a node and everything beneath it from an ordinary tree", async () => {
    cache = new Map([
      [NODE_A, null],
      [NODE_B, NODE_A],
      [NODE_C, null],
    ]);

    const result = await deleteNode(NODE_A);

    assert.equal(result.isError, false, result.payload.message);
    assert.deepEqual([...cache.keys()], [NODE_C]);
  });
});
