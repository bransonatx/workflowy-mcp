import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { ADMIN_COOKIE_NAME, isAdminAuthenticated } from "../app/api/admin/_auth";
import { MIN_SECRET_LENGTH } from "../app/lib/security";

function sessionCookie(secret: string): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ iat: now, exp: now + 3600 })).toString("base64url");
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${ADMIN_COOKIE_NAME}=${payload}.${signature}`;
}

function requestWith(cookie: string): NextRequest {
  return new NextRequest("https://app.example/api/admin/logs", { headers: { cookie } });
}

afterEach(() => {
  delete process.env.ADMIN_SECRET;
});

describe("admin session check", () => {
  it("rejects a correctly signed cookie when ADMIN_SECRET is too short to log in with", () => {
    process.env.ADMIN_SECRET = "hunter2";

    assert.equal(isAdminAuthenticated(requestWith(sessionCookie("hunter2"))), false);
  });

  it("accepts a correctly signed cookie when ADMIN_SECRET is long enough", () => {
    const secret = "n".repeat(MIN_SECRET_LENGTH);
    process.env.ADMIN_SECRET = secret;

    assert.equal(isAdminAuthenticated(requestWith(sessionCookie(secret))), true);
    assert.equal(isAdminAuthenticated(requestWith(sessionCookie("o".repeat(MIN_SECRET_LENGTH)))), false);
  });
});
