import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { MIN_SECRET_LENGTH, clearAllRateLimits } from "../app/lib/security";

const ADMIN_SECRET = "m".repeat(MIN_SECRET_LENGTH);
const CHUNK_BYTES = 64 * 1024;
const STREAMED_BYTES = 64 * 1024 * 1024;

before(() => {
  process.env.ADMIN_SECRET = ADMIN_SECRET;
});

beforeEach(() => {
  clearAllRateLimits();
});

function chunkedLoginRequest(totalBytes: number): { request: NextRequest; pulled: () => number } {
  let pulled = 0;
  const chunk = new Uint8Array(CHUNK_BYTES).fill(0x61);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= totalBytes) {
        controller.close();
        return;
      }
      pulled += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });

  const request = new NextRequest("https://workflowy.example/api/admin/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Real-IP": "203.0.113.9" },
    body,
    duplex: "half",
  } as ConstructorParameters<typeof NextRequest>[1]);
  return { request, pulled: () => pulled };
}

function jsonLoginRequest(body: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("https://workflowy.example/api/admin/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Real-IP": "203.0.113.10", ...headers },
    body,
  });
}

describe("admin login body limit", () => {
  it("stops reading an unauthenticated chunked body once it passes the limit", async () => {
    const { POST } = await import("../app/api/admin/login/route");
    const { request, pulled } = chunkedLoginRequest(STREAMED_BYTES);

    const response = await POST(request);

    assert.equal(response.status, 413);
    assert.ok(
      pulled() <= 4 * CHUNK_BYTES,
      `server pulled ${pulled()} of ${STREAMED_BYTES} bytes before answering`,
    );
  });

  it("still logs in with the right secret and rejects a wrong one", async () => {
    const { POST } = await import("../app/api/admin/login/route");

    const ok = await POST(jsonLoginRequest(JSON.stringify({ secret: ADMIN_SECRET })));
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("set-cookie") ?? "", /workflowy_mcp_admin=/);

    const wrong = await POST(jsonLoginRequest(JSON.stringify({ secret: "n".repeat(40) })));
    assert.equal(wrong.status, 401);
  });

  it("treats a body that is not a JSON object as a wrong secret", async () => {
    const { POST } = await import("../app/api/admin/login/route");

    for (const body of ["null", "42", "not json", ""]) {
      const response = await POST(jsonLoginRequest(body));
      assert.equal(response.status, 401, `body ${JSON.stringify(body)}`);
    }
  });

  it("still refuses a declared Content-Length over the limit without reading", async () => {
    const { POST } = await import("../app/api/admin/login/route");
    const response = await POST(
      jsonLoginRequest("{}", { "Content-Length": String(1_000_000) }),
    );
    assert.equal(response.status, 413);
  });
});
