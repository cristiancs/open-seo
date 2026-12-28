import { beforeEach, expect, it, vi } from "vitest";
import { resolveCloudflareAccessContext } from "./cloudflareAccess";
const mocks = vi.hoisted(() => ({
  env: {
    TEAM_DOMAIN: "https://team.cloudflareaccess.com",
    POLICY_AUD: "audience",
    ACCESS_SERVICE_TOKEN_CLIENT_ID: "client.access",
  },
  verify: vi.fn(),
  resolve: vi.fn(),
}));
vi.mock("cloudflare:workers", () => ({ env: mocks.env }));
vi.mock("jose", () => ({
  createRemoteJWKSet: () => "jwks",
  jwtVerify: mocks.verify,
}));
vi.mock("./delegated", () => ({
  resolveSharedWorkspaceContext: mocks.resolve,
}));
beforeEach(() => {
  mocks.env.ACCESS_SERVICE_TOKEN_CLIENT_ID = "client.access";
  mocks.resolve.mockResolvedValue({ userId: "service" });
  mocks.verify.mockResolvedValue({
    payload: { common_name: "client.access", type: "app" },
  });
});
const headers = new Headers({
  "cf-access-jwt-assertion": "local-test-assertion",
});
it("preserves the deployed service identity only after issuer/audience verification", async () => {
  await expect(resolveCloudflareAccessContext(headers)).resolves.toEqual({
    userId: "service",
  });
  expect(mocks.verify).toHaveBeenCalledWith("local-test-assertion", "jwks", {
    issuer: "https://team.cloudflareaccess.com",
    audience: "audience",
  });
  expect(mocks.resolve).toHaveBeenCalledWith(
    "cloudflare-access-service-token:client.access",
    "api-client@openseo.local",
  );
});
it.each([
  { common_name: "other.access", type: "app" },
  { common_name: "client.access", type: "user" },
  {},
])(
  "rejects a verified payload without the configured service identity or human identity: %j",
  async (payload) => {
    mocks.verify.mockResolvedValue({ payload });
    await expect(resolveCloudflareAccessContext(headers)).rejects.toMatchObject(
      { code: "UNAUTHENTICATED" },
    );
    expect(mocks.resolve).not.toHaveBeenCalled();
  },
);
it("never resolves a service identity when token verification fails", async () => {
  mocks.verify.mockRejectedValue(new Error("invalid local fixture"));
  await expect(resolveCloudflareAccessContext(headers)).rejects.toThrow();
  expect(mocks.resolve).not.toHaveBeenCalled();
});
it("preserves the normal human identity path", async () => {
  mocks.verify.mockResolvedValue({
    payload: { sub: "human", email: "human@example.com", type: "user" },
  });
  await resolveCloudflareAccessContext(headers);
  expect(mocks.resolve).toHaveBeenCalledWith("human", "human@example.com");
});
