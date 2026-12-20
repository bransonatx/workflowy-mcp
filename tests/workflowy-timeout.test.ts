import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { MIN_SECRET_LENGTH, clearAllRateLimits } from "../app/lib/security";

const ACCESS_SECRET = "t".repeat(MIN_SECRET_LENGTH);
const HANG_MS = 1500;
const realFetch = globalThis.fetch;

let hang: "headers" | "body" = "headers";

function whenAborted(signal: AbortSignal | null | undefined, onAbort: (reason: unknown) => void): void {
  signal?.addEventListener("abort", () => onAbort(signal.reason), { once: true });
}

before(() => {
  process.env.MCP_ACCESS_SECRET = ACCESS_SECRET;
  process.env.WORKFLOWY_API_KEY = "wf-timeout-test-key";
  process.env.ADMIN_SECRET = "u".repeat(MIN_SECRET_LENGTH);
  process.env.WORKFLOWY_TIMEOUT_MS = "50";
  delete process.env.DATABASE_URL;
  delete process.env.ALLOWED_ORIGINS;

  // Stands in for a Workflowy that stops answering. Without a timeout it
  // answers after HANG_MS so the test fails on its assertions instead of hanging.
  globalThis.fetch = ((_input: RequestInfo | URL, init: RequestInit = {}) => {
    const late = JSON.stringify({ aaaaaaaaaaaa: "answered late" });

    if (hang === "headers") {
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response(late, { status: 200 })), HANG_MS);
        whenAborted(init.signal, (reason) => {
          clearTimeout(timer);
          reject(reason);
        });
      });
    }

    return Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const timer = setTimeout(() => {
              controller.enqueue(new TextEncoder().encode(late));
              controller.close();
            }, HANG_MS);
            whenAborted(init.signal, (reason) => {
              clearTimeout(timer);
              controller.error(reason);
            });
          },
        }),
        { status: 200 },
      ),
    );
  }) as typeof fetch;
});

beforeEach(() => {
  clearAllRateLimits();
});

after(() => {
  globalThis.fetch = realFetch;
  delete process.env.WORKFLOWY_TIMEOUT_MS;
});

async function readDoc(): Promise<{ elapsedMs: number; payload: { error?: boolean; message?: string } }> {
  const { handleMcpRequest } = await import("../app/api/[transport]/route");
  const startedAt = Date.now();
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
        params: { name: "read_doc", arguments: { node_id: "aaaaaaaaaaaa" } },
      }),
    }),
  );
  const body = (await response.json()) as {
    result?: { content?: Array<{ text?: string }> };
  };
  return {
    elapsedMs: Date.now() - startedAt,
    payload: JSON.parse(body.result?.content?.[0]?.text ?? "{}"),
  };
}

describe("Workflowy request timeout", () => {
  it("gives up when Workflowy never sends a response", async () => {
    hang = "headers";
    const { elapsedMs, payload } = await readDoc();

    assert.equal(payload.error, true);
    assert.match(payload.message ?? "", /Workflowy did not respond within/);
    assert.ok(elapsedMs < HANG_MS, `took ${elapsedMs}ms`);
  });

  it("gives up when Workflowy stalls partway through the response body", async () => {
    hang = "body";
    const { elapsedMs, payload } = await readDoc();

    assert.equal(payload.error, true);
    assert.match(payload.message ?? "", /Workflowy did not respond within/);
    assert.ok(elapsedMs < HANG_MS, `took ${elapsedMs}ms`);
  });
});
