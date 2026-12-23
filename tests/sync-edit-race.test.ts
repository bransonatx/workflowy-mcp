import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { MIN_SECRET_LENGTH, clearAllRateLimits } from "../app/lib/security";

const ACCESS_SECRET = "r".repeat(MIN_SECRET_LENGTH);
const PARENT = "aaaaaaaaaaaa";
const NEW_NODE = "cccccccccccc";
const realFetch = globalThis.fetch;

let meta = new Map<string, string>();
let cachedIds = new Set<string>();
let outline: Array<{ id: string; name: string; parent_id?: string }> = [];
let holdExport: Promise<void> | null = null;
let exportRequested: (() => void) | null = null;

function result(fields: string[], rows: unknown[][], command = "SELECT") {
  return {
    command,
    rowCount: rows.length,
    fields: fields.map((name) => ({ name, dataTypeID: 25 })),
    rows,
  };
}

function runQuery(query: string, params: unknown[]) {
  if (/'last_export_called_at'[\s\S]*RETURNING value/.test(query)) {
    const previous = meta.get("last_export_called_at");
    if (previous && Date.now() - new Date(previous).getTime() < 60_000) {
      return result(["value"], [], "INSERT");
    }
    meta.set("last_export_called_at", String(params[1]));
    return result(["value"], [[String(params[1])]], "INSERT");
  }
  if (/INSERT INTO workflowy_sync_meta/.test(query)) {
    meta.set(String(params[1]), String(params[2]));
    return result([], [], "INSERT");
  }
  if (/SELECT value\s+FROM workflowy_sync_meta/.test(query)) {
    const value = meta.get(String(params[1]));
    return result(["value"], value === undefined ? [] : [[value]]);
  }
  if (/SELECT COUNT\(\*\)::int AS count/.test(query)) {
    return { ...result(["count"], [[String(cachedIds.size)]]), fields: [{ name: "count", dataTypeID: 23 }] };
  }
  if (/DELETE FROM workflowy_nodes WHERE account_key = \$1$/.test(query.trim())) {
    cachedIds.clear();
    return result([], [], "DELETE");
  }
  if (/jsonb_to_recordset/.test(query)) {
    for (const node of JSON.parse(String(params[1])) as Array<{ id: string }>) {
      cachedIds.add(node.id);
    }
    return result([], [], "INSERT");
  }
  if (/INSERT INTO workflowy_nodes/.test(query)) {
    cachedIds.add(String(params[1]));
    return result([], [], "INSERT");
  }
  return result([], []);
}

before(() => {
  process.env.MCP_ACCESS_SECRET = ACCESS_SECRET;
  process.env.WORKFLOWY_API_KEY = "wf-sync-race-test-key";
  process.env.ADMIN_SECRET = "s".repeat(MIN_SECRET_LENGTH);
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
      if (Array.isArray(body.queries)) {
        const results = body.queries.map((item) => runQuery(item.query, item.params ?? []));
        return new Response(JSON.stringify({ results }), { status: 200 });
      }
      return new Response(JSON.stringify(runQuery(body.query ?? "", body.params ?? [])), {
        status: 200,
      });
    }

    if (url.pathname === "/api/v1/nodes-export") {
      const snapshot = outline.map((node) => ({ ...node }));
      exportRequested?.();
      if (holdExport) {
        await holdExport;
      }
      return new Response(JSON.stringify({ nodes: snapshot }), { status: 200 });
    }
    if (url.pathname === "/api/llm/doc/edit") {
      outline.push({ id: NEW_NODE, name: "Buy oat milk", parent_id: PARENT });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.pathname === "/api/v1/nodes") {
      const parentId = url.searchParams.get("parent_id");
      return new Response(
        JSON.stringify({ nodes: outline.filter((node) => node.parent_id === parentId) }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  }) as typeof fetch;
});

beforeEach(() => {
  meta = new Map();
  cachedIds = new Set();
  outline = [{ id: PARENT, name: "Groceries" }];
  holdExport = null;
  exportRequested = null;
  clearAllRateLimits();
});

after(() => {
  globalThis.fetch = realFetch;
});

async function callTool(name: string, args: Record<string, unknown>) {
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
        params: { name, arguments: args },
      }),
    }),
  );
  const body = (await response.json()) as {
    result?: { content?: Array<{ text?: string }> };
  };
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}");
}

const insertUnderParent = {
  root: PARENT,
  operations: [{ op: "insert", under: PARENT, items: [{ n: "Buy oat milk" }] }],
};

describe("full sync racing an edit", () => {
  it("keeps the cache stale when an edit lands while the export downloads", async () => {
    let release!: () => void;
    holdExport = new Promise<void>((resolve) => (release = resolve));
    const requested = new Promise<void>((resolve) => (exportRequested = resolve));

    const sync = callTool("sync_nodes", {});
    await requested;
    const edit = await callTool("edit_doc", insertUnderParent);
    assert.equal(edit.success, true);
    release();
    const synced = await sync;
    assert.equal(synced.success, true);

    // The export was taken before the edit, so the new node is not cached.
    assert.equal(cachedIds.has(NEW_NODE), false);
    const status = await callTool("cache_status", {});
    assert.equal(status.is_stale, true);
  });

  it("marks the cache fresh when the edit happened before the sync started", async () => {
    await callTool("edit_doc", insertUnderParent);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const synced = await callTool("sync_nodes", {});

    assert.equal(synced.success, true);
    assert.equal(cachedIds.has(NEW_NODE), true);
    const status = await callTool("cache_status", {});
    assert.equal(status.is_stale, false);
  });

  it("still reports an edited cache as stale with no sync running", async () => {
    await callTool("sync_nodes", {});
    assert.equal((await callTool("cache_status", {})).is_stale, false);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await callTool("edit_doc", insertUnderParent);
    assert.equal((await callTool("cache_status", {})).is_stale, true);
  });
});
