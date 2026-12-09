import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import test from "node:test";
import { requestOrigin, type VercelRequest } from "../src/http.js";
import {
  authorizationServerMetadata,
  handleAuthorize,
  handleRegister,
  isAllowedRedirectUri,
  isValidClientId,
  protectedResourceMetadata,
} from "../src/oauth.js";

test("OAuth metadata binds tokens to the MCP resource and advertises PKCE + registration", () => {
  const origin = "https://gw2-mcp.vercel.app";
  const resource = protectedResourceMetadata(origin);
  const authorization = authorizationServerMetadata(origin);

  assert.equal(resource.resource, `${origin}/mcp`);
  assert.deepEqual(resource.authorization_servers, [origin]);
  assert.equal(authorization.issuer, origin);
  assert.equal(authorization.registration_endpoint, `${origin}/oauth/register`);
  assert.deepEqual(authorization.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(authorization.token_endpoint_auth_methods_supported, ["none", "private_key_jwt"]);
  assert.deepEqual(authorization.grant_types_supported, ["authorization_code", "refresh_token"]);
  assert.equal(authorization.client_id_metadata_document_supported, true);
});

test("OAuth client validation accepts standard MCP clients (Claude, ChatGPT, loopback) and rejects insecure HTTP", () => {
  assert.equal(isValidClientId("https://chatgpt.com/oauth/client.json"), true);
  assert.equal(isValidClientId("mcp_123456"), true);
  assert.equal(isValidClientId(""), false);

  assert.equal(isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback"), true);
  assert.equal(isAllowedRedirectUri("https://chatgpt.com/connector_platform_oauth_redirect"), true);
  assert.equal(isAllowedRedirectUri("http://127.0.0.1:54321/callback"), true);
  assert.equal(isAllowedRedirectUri("http://localhost:3000/oauth/callback"), true);
  assert.equal(isAllowedRedirectUri("http://evil.example.com/callback"), false);
  assert.equal(isAllowedRedirectUri("https://claude.ai/callback#fragment"), false);

  process.env.ALLOWED_REDIRECT_HOSTS = "claude.ai, chatgpt.com";
  try {
    assert.equal(isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback"), true);
    assert.equal(isAllowedRedirectUri("https://untrusted.example.com/callback"), false);
  } finally {
    delete process.env.ALLOWED_REDIRECT_HOSTS;
  }

  assert.throws(
    () => requestOrigin({ headers: { host: 'evil.com", error="pwned' } } as unknown as IncomingMessage),
    /Invalid or missing request host/,
  );
});

test("ChatGPT authorization requires the exact redirect declared for its client ID", async (t) => {
  const stableClient = "https://chatgpt.com/oauth/client.json";
  const stableRedirect = "https://chatgpt.com/connector_platform_oauth_redirect";
  const dedicatedClient = "https://chatgpt.com/oauth/callback_123/client.json";
  const dedicatedRedirect = "https://chatgpt.com/connector/oauth/callback_123";
  const invalidClient = "https://chatgpt.com/oauth/other/client.json";
  const metadata = new Map([
    [stableClient, { client_id: stableClient, redirect_uris: [stableRedirect] }],
    [dedicatedClient, { client_id: dedicatedClient, redirect_uris: [dedicatedRedirect] }],
    [invalidClient, { client_id: stableClient, redirect_uris: [stableRedirect] }],
  ]);
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(options.redirect, "error");
    assert.ok(metadata.has(url), `Unexpected metadata request: ${url}`);
    return Response.json(metadata.get(url));
  });

  async function authorize(clientId: string, redirectUri: string, method = "GET") {
    const form = {
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
      resource: "https://gw2-mcp.vercel.app/mcp",
      state: "test-state",
    };
    const request = {
      method,
      headers: { host: "gw2-mcp.vercel.app" },
      url: `\/oauth/authorize?${new URLSearchParams(form)}`,
      body: form,
    } as unknown as VercelRequest;
    const response = { statusCode: 0, setHeader() {}, end() {} };
    await handleAuthorize(request, response as unknown as ServerResponse);
    return response.statusCode;
  }

  assert.equal(await authorize(stableClient, stableRedirect), 200);
  assert.equal(await authorize(dedicatedClient, dedicatedRedirect), 200);
  assert.equal(await authorize(dedicatedClient, stableRedirect), 403);
  assert.equal(await authorize(stableClient, dedicatedRedirect, "POST"), 403);
  assert.equal(await authorize(invalidClient, stableRedirect), 403);
});

test("RFC 7591 dynamic client registration issues a stateless client_id", async () => {
  let status = 0;
  let payload = "";
  const request = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: {
      client_name: "Claude",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
    },
  } as unknown as VercelRequest;
  const response = {
    set statusCode(code: number) {
      status = code;
    },
    get statusCode() {
      return status;
    },
    setHeader() {},
    end(value: string) {
      payload = value;
    },
  } as unknown as ServerResponse;

  await handleRegister(request, response);

  assert.equal(status, 201);
  const parsed = JSON.parse(payload) as { client_id: string; client_name: string; redirect_uris: string[] };
  assert.match(parsed.client_id, /^mcp_/);
  assert.equal(parsed.client_name, "Claude");
  assert.deepEqual(parsed.redirect_uris, ["https://claude.ai/api/mcp/auth_callback"]);
});
