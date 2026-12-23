import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import {
  MIN_SECRET_LENGTH,
  clearAllRateLimits,
  clientRateLimitKey,
} from "../app/lib/security";

const ACCESS_SECRET = "1".repeat(MIN_SECRET_LENGTH);
const ADMIN_SECRET = "2".repeat(MIN_SECRET_LENGTH);
const WRONG_SECRET = "3".repeat(MIN_SECRET_LENGTH);
const OWNER_IP = "198.51.100.7";
const ATTACKER_IP = "203.0.113.99";

before(() => {
  process.env.MCP_ACCESS_SECRET = ACCESS_SECRET;
  process.env.WORKFLOWY_API_KEY = "wf-rate-limit-test-key";
  process.env.ADMIN_SECRET = ADMIN_SECRET;
  delete process.env.DATABASE_URL;
  delete process.env.ALLOWED_ORIGINS;
});

beforeEach(() => {
  delete process.env.VERCEL;
  delete process.env.TRUST_PROXY_HEADERS;
  clearAllRateLimits();
});

afterEach(() => {
  delete process.env.VERCEL;
  delete process.env.TRUST_PROXY_HEADERS;
  clearAllRateLimits();
});

async function mcp(token: string, headers: Record<string, string> = {}): Promise<number> {
  const { handleMcpRequest } = await import("../app/api/[transport]/route");
  const response = await handleMcpRequest(
    new Request("https://workflowy.example/api/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "rate-limit-test", version: "0.0.0" },
        },
      }),
    }),
  );
  await response.text();
  return response.status;
}

async function login(secret: string, headers: Record<string, string> = {}): Promise<number> {
  const { POST } = await import("../app/api/admin/login/route");
  const response = await POST(
    new NextRequest("https://workflowy.example/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ secret }),
    }),
  );
  return response.status;
}

async function repeat(times: number, action: () => Promise<number>): Promise<number> {
  let status = 0;
  for (let index = 0; index < times; index += 1) {
    status = await action();
  }
  return status;
}

describe("rate limit client identity", () => {
  it("does not let anonymous failures lock out a client that has no address", async () => {
    assert.equal(await repeat(40, () => mcp(WRONG_SECRET)), 401);
    assert.equal(await mcp(ACCESS_SECRET), 200);

    assert.equal(await repeat(12, () => login("wrong")), 401);
    assert.equal(await login(ADMIN_SECRET), 200);
  });

  it("ignores client-supplied address headers when no proxy is declared", async () => {
    const spoofed = { "x-real-ip": OWNER_IP, "x-forwarded-for": ATTACKER_IP };

    assert.equal(clientRateLimitKey(new Request("https://a.example", { headers: spoofed }), "mcp"), null);
    assert.equal(await repeat(40, () => mcp(WRONG_SECRET, spoofed)), 401);
    assert.equal(await mcp(ACCESS_SECRET, { "x-forwarded-for": OWNER_IP }), 200);
  });

  for (const [name, variable] of [["on Vercel", "VERCEL"], ["behind a declared proxy", "TRUST_PROXY_HEADERS"]]) {
    it(`still limits each address separately ${name}`, async () => {
      process.env[variable] = "1";
      const attacker = { "x-real-ip": ATTACKER_IP };
      const owner = { "x-real-ip": OWNER_IP };

      assert.equal(await repeat(30, () => mcp(WRONG_SECRET, attacker)), 401);
      assert.equal(await mcp(WRONG_SECRET, attacker), 429);
      assert.equal(await mcp(ACCESS_SECRET, attacker), 429);
      assert.equal(await mcp(ACCESS_SECRET, owner), 200);

      assert.equal(await repeat(8, () => login("wrong", attacker)), 401);
      assert.equal(await login(ADMIN_SECRET, attacker), 429);
      assert.equal(await login(ADMIN_SECRET, owner), 200);
    });
  }

  it("has no shared bucket for requests without an address, even behind a proxy", async () => {
    process.env.VERCEL = "1";

    assert.equal(clientRateLimitKey(new Request("https://a.example"), "mcp"), null);
    assert.equal(await repeat(40, () => mcp(WRONG_SECRET)), 401);
    assert.equal(await mcp(ACCESS_SECRET), 200);
  });
});
