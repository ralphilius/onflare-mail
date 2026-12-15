import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const TEST_ADMIN_INITIAL_PASSWORD = "test-admin-password-long-enough";

async function login(password: string): Promise<Response> {
  return SELF.fetch("http://localhost/admin/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
}

describe("admin login throttling", () => {
  it("atomically admits concurrent failures so exactly the sixth attempt is locked", async () => {
    const correct = await login(TEST_ADMIN_INITIAL_PASSWORD);
    expect(correct.status).toBe(200);

    const responses = await Promise.all(Array.from({ length: 6 }, (_, index) => login(`wrong-password-${index}`)));
    const statuses = responses.map((response) => response.status);
    expect(statuses.filter((status) => status === 401)).toHaveLength(5);
    expect(statuses.filter((status) => status === 429)).toHaveLength(1);

    const bodies = await Promise.all(responses.map((response) => response.json() as Promise<Record<string, unknown>>));
    const unauthorizedCodes = bodies.filter((_, index) => statuses[index] === 401).map((body) => body.code);
    const lockedCodes = bodies.filter((_, index) => statuses[index] === 429).map((body) => body.code);
    expect(unauthorizedCodes).toEqual(Array(5).fill("invalid_admin_password"));
    expect(lockedCodes).toEqual(["admin_login_locked"]);
  });
});
