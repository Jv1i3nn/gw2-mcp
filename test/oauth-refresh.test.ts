import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { openToken, sealToken } from "../src/oauth-token.js";
import { resolveAccessToken } from "../src/oauth.js";
import { startStandaloneServer } from "../src/standalone.js";

const clientId = "https://chatgpt.com/oauth/client.json";
const assertionType = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const hour = 60 * 60_000;
const month = 30 * 24 * hour;

test("ChatGPT can renew one-hour access within a fixed 30-day authorization", async (t) => {
  const previousSecret = process.env.OAUTH_SECRET;
  process.env.OAUTH_SECRET = "refresh-test-secret";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.OAUTH_SECRET;
    else process.env.OAUTH_SECRET = previousSecret;
  });
  const server = await startStandaloneServer(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const resource = `${origin}/mcp`;
  const fetchLocal = globalThis.fetch;

  async function postToken(form: Record<string, string>) {
    const response = await fetchLocal(`${origin}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams(form),
    });
    const body = await response.json() as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string };
    return { status: response.status, body };
  }

  const startedAt = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: startedAt });
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...await exportJWK(publicKey), kid: "chatgpt-test", alg: "RS256" };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, "https://chatgpt.com/oauth/jwks.json");
    return Response.json({ keys: [jwk] });
  });

  async function signedRequest(audience = `${origin}/oauth/token`) {
    return {
      client_assertion_type: assertionType,
      client_assertion: await new SignJWT({})
        .setProtectedHeader({ alg: "RS256", kid: "chatgpt-test" })
        .setIssuer(clientId)
        .setSubject(clientId)
        .setAudience(audience)
        .setExpirationTime(Math.floor(Date.now() / 1000) + 60)
        .sign(privateKey),
    };
  }

  const verifier = "v".repeat(43);
  const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
  function exchange(callbackClientId: string) {
    return {
      grant_type: "authorization_code",
      code: sealToken({
        type: "authorization_code",
        clientId: callbackClientId,
        redirectUri: redirect,
        resource,
        codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
        gw2Key: "gw2-test-key",
        scope: "gw2:read",
        expiresAt: Date.now() + 5 * 60_000,
      }),
      code_verifier: verifier,
      redirect_uri: redirect,
      resource,
    };
  }

  const legacy = await postToken({ ...exchange("mcp_public"), client_id: "mcp_public" });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.body.expires_in, month / 1000);
  assert.equal(legacy.body.refresh_token, undefined);

  const initial = await postToken({ ...exchange(clientId), ...await signedRequest(origin) });
  assert.equal(initial.status, 200);
  assert.equal(initial.body.expires_in, hour / 1000);
  const { access_token: access, refresh_token: refresh } = initial.body;
  assert.ok(access && refresh);
  assert.notEqual(access, refresh);
  assert.equal(resolveAccessToken(access, resource), "gw2-test-key");
  assert.throws(() => resolveAccessToken(refresh, resource), /Invalid access token/);
  assert.equal(openToken(refresh).expiresAt, startedAt + month);

  const renewal = { grant_type: "refresh_token", refresh_token: refresh };
  assert.equal((await postToken(renewal)).body.error, "invalid_client");
  assert.equal((await postToken({ ...renewal, ...await signedRequest("https://other.example") })).body.error, "invalid_client");
  const signedRenewal = { ...renewal, ...await signedRequest() };
  assert.equal((await postToken({ ...signedRenewal, client_id: "mcp_other" })).body.error, "invalid_client");
  assert.equal((await postToken({ ...signedRenewal, resource: "https://other.example/mcp" })).body.error, "invalid_target");
  assert.equal((await postToken({ ...signedRenewal, refresh_token: access })).body.error, "invalid_grant");

  t.mock.timers.setTime(startedAt + hour);
  assert.throws(() => openToken(access), /Token expired/);
  const expiredAssertion = await postToken(signedRenewal);
  assert.equal(expiredAssertion.status, 401);
  assert.equal(expiredAssertion.body.error, "invalid_client");
  const renewed = await postToken({ ...renewal, ...await signedRequest() });
  assert.equal(renewed.status, 200);
  assert.equal(renewed.body.expires_in, hour / 1000);
  assert.ok(renewed.body.access_token);
  assert.equal(resolveAccessToken(renewed.body.access_token, resource), "gw2-test-key");
  assert.equal(renewed.body.refresh_token, undefined);

  t.mock.timers.setTime(startedAt + month - 30_000);
  const lastRenewal = { ...renewal, ...await signedRequest() };
  assert.equal((await postToken(lastRenewal)).body.expires_in, 30);
  t.mock.timers.setTime(startedAt + month);
  assert.equal((await postToken(lastRenewal)).body.error, "invalid_grant");
});
