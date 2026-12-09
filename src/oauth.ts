import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { readForm, readJson, redirect, requestOrigin, requestUrl, sendHtml, sendJson, type VercelRequest } from "./http.js";
import { openToken, sealToken, verifyPkce, type AuthorizationCodePayload } from "./oauth-token.js";

const SCOPE = "gw2:read";
const CODE_LIFETIME_MS = 5 * 60_000;
const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60_000;
const RENEWABLE_ACCESS_TOKEN_LIFETIME_MS = 60 * 60_000;
const JWT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const CHATGPT_CLIENT_ID = /^https:\/\/chatgpt\.com\/oauth(?:\/[A-Za-z0-9_-]+)?\/client\.json$/;
const chatGptKeys = createRemoteJWKSet(new URL("https://chatgpt.com/oauth/jwks.json"));
const chatGptClientMetadata = z.object({
  client_id: z.string(),
  redirect_uris: z.array(z.string()).nonempty(),
});

export function protectedResourceMetadata(origin: string) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_documentation: `${origin}/`,
  };
}

export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    client_id_metadata_document_supported: true,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
    token_endpoint_auth_signing_alg_values_supported: ["RS256"],
    scopes_supported: [SCOPE],
    authorization_response_iss_parameter_supported: true,
  };
}

/** Stateless RFC 7591 dynamic client registration for MCP clients (Claude, Desktop, etc.). */
export async function handleRegister(request: VercelRequest, response: ServerResponse): Promise<void> {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "method_not_allowed" }, { Allow: "POST" });
    return;
  }

  try {
    const body = await readJson(request);
    const rawRedirects = body.redirect_uris;
    if (!Array.isArray(rawRedirects) || rawRedirects.length === 0 || !rawRedirects.every((uri): uri is string => typeof uri === "string" && isAllowedRedirectUri(uri))) {
      throw new OAuthError("invalid_redirect_uri", "redirect_uris must be a non-empty array of HTTPS or loopback HTTP URIs");
    }

    const clientName = typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim() : "MCP Client";
    sendJson(response, 201, {
      client_id: `mcp_${randomUUID()}`,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName,
      redirect_uris: rawRedirects,
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  } catch (error) {
    const oauthError = error instanceof OAuthError ? error : new OAuthError("invalid_client_metadata", "Invalid client registration payload");
    sendJson(response, oauthError.status, { error: oauthError.code, error_description: oauthError.description });
  }
}

export async function handleAuthorize(request: VercelRequest, response: ServerResponse): Promise<void> {
  const parameters = request.method === "POST" ? await readForm(request) : requestUrl(request).searchParams;
  const origin = requestOrigin(request);

  try {
    const oauth = await validateAuthorizationRequest(parameters, origin);
    if (request.method === "GET") {
      sendHtml(response, 200, authorizationPage(oauth));
      return;
    }
    if (request.method !== "POST") {
      sendJson(response, 405, { error: "method_not_allowed" }, { Allow: "GET, POST" });
      return;
    }

    const gw2Key = parameters.get("gw2_key")?.trim();
    if (!gw2Key) throw new OAuthError("invalid_request", "La clé API Guild Wars 2 est obligatoire.");
    await validateGw2Key(gw2Key);

    const code = sealToken({
      type: "authorization_code",
      gw2Key,
      clientId: oauth.clientId,
      redirectUri: oauth.redirectUri,
      codeChallenge: oauth.codeChallenge,
      resource: oauth.resource,
      scope: oauth.scope,
      expiresAt: Date.now() + CODE_LIFETIME_MS,
    });
    const destination = new URL(oauth.redirectUri);
    destination.searchParams.set("code", code);
    destination.searchParams.set("state", oauth.state);
    destination.searchParams.set("iss", origin);
    redirect(response, destination.toString());
  } catch (error) {
    const oauthError = error instanceof OAuthError ? error : new OAuthError("server_error", "Erreur interne d’autorisation.");
    sendHtml(response, oauthError.status, errorPage(oauthError.description));
  }
}

export async function handleToken(request: VercelRequest, response: ServerResponse): Promise<void> {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "method_not_allowed" }, { Allow: "POST" });
    return;
  }

  try {
    const form = await readForm(request);
    const grantType = form.get("grant_type");
    if (grantType === "refresh_token") {
      const payload = openToken(required(form, "refresh_token"));
      const origin = requestOrigin(request);
      if (payload.type !== "refresh_token" || payload.resource !== `${origin}/mcp`) {
        throw new OAuthError("invalid_grant", "Invalid refresh token for this resource");
      }
      if (form.has("resource") && form.get("resource") !== payload.resource) {
        throw new OAuthError("invalid_target", "Invalid refresh resource");
      }
      if (form.has("scope") && form.get("scope") !== payload.scope) {
        throw new OAuthError("invalid_scope", "Invalid refresh scope");
      }
      await verifyChatGptClient(form, payload.clientId, origin);
      sendJson(response, 200, issueAccessToken(payload, RENEWABLE_ACCESS_TOKEN_LIFETIME_MS, payload.expiresAt));
      return;
    }

    if (grantType !== "authorization_code") throw new OAuthError("unsupported_grant_type", "Unsupported grant type");
    const payload = openToken(required(form, "code"));
    if (payload.type !== "authorization_code") throw new OAuthError("invalid_grant", "Invalid authorization code");
    const signed = form.has("client_assertion") || form.has("client_assertion_type");
    validateCodeExchange(payload, {
      clientId: signed && !form.has("client_id") ? payload.clientId : required(form, "client_id"),
      redirectUri: required(form, "redirect_uri"),
      resource: required(form, "resource"),
      verifier: required(form, "code_verifier"),
    });
    if (!signed) {
      sendJson(response, 200, issueAccessToken(payload, SESSION_LIFETIME_MS));
      return;
    }

    const origin = requestOrigin(request);
    if (payload.resource !== `${origin}/mcp`) throw new OAuthError("invalid_target", "Invalid authorization resource");
    await verifyChatGptClient(form, payload.clientId, origin);
    const refreshToken = sealToken({
      type: "refresh_token",
      clientId: payload.clientId,
      gw2Key: payload.gw2Key,
      resource: payload.resource,
      scope: payload.scope,
      expiresAt: Date.now() + SESSION_LIFETIME_MS,
    });
    sendJson(response, 200, {
      ...issueAccessToken(payload, RENEWABLE_ACCESS_TOKEN_LIFETIME_MS),
      refresh_token: refreshToken,
    });
  } catch (error) {
    const oauthError = error instanceof OAuthError ? error : new OAuthError("invalid_grant", "Invalid or expired OAuth grant");
    sendJson(response, oauthError.status, { error: oauthError.code, error_description: oauthError.description });
  }
}

function issueAccessToken(
  grant: Pick<AuthorizationCodePayload, "gw2Key" | "resource" | "scope">,
  lifetimeMs: number,
  refreshExpiresAt = Number.POSITIVE_INFINITY,
) {
  const now = Date.now();
  const expiresAt = Math.min(now + lifetimeMs, refreshExpiresAt);
  if (expiresAt <= now) throw new OAuthError("invalid_grant", "Refresh token expired");
  return {
    access_token: sealToken({
      type: "access_token",
      gw2Key: grant.gw2Key,
      audience: grant.resource,
      scope: grant.scope,
      issuedAt: now,
      expiresAt,
    }),
    token_type: "Bearer",
    expires_in: Math.floor((expiresAt - now) / 1000),
    scope: grant.scope,
  };
}

async function verifyChatGptClient(form: URLSearchParams, clientId: string, origin: string): Promise<void> {
  const assertion = form.get("client_assertion");
  if (!CHATGPT_CLIENT_ID.test(clientId) || !assertion || form.get("client_assertion_type") !== JWT_ASSERTION_TYPE
      || (form.has("client_id") && form.get("client_id")?.trim() !== clientId)) {
    throw new OAuthError("invalid_client", "A signed ChatGPT client assertion is required", 401);
  }
  try {
    await jwtVerify(assertion, chatGptKeys, {
      issuer: clientId,
      subject: clientId,
      audience: [origin, `${origin}/oauth/token`],
      algorithms: ["RS256"],
      requiredClaims: ["exp"],
    });
  } catch {
    throw new OAuthError("invalid_client", "Invalid ChatGPT client assertion", 401);
  }
}

export function resolveAccessToken(rawToken: string, expectedAudience: string): string {
  const payload = openToken(rawToken);
  if (payload.type !== "access_token" || payload.audience !== expectedAudience || !payload.scope.split(" ").includes(SCOPE)) {
    throw new Error("Invalid access token");
  }
  return payload.gw2Key;
}

async function validateAuthorizationRequest(parameters: URLSearchParams, origin: string) {
  if (parameters.get("response_type") !== "code") throw new OAuthError("unsupported_response_type", "Seul le flux Authorization Code est accepté.");
  const clientId = required(parameters, "client_id");
  const redirectUri = required(parameters, "redirect_uri");
  const codeChallenge = required(parameters, "code_challenge");
  const state = required(parameters, "state");
  const resource = required(parameters, "resource");
  if (parameters.get("code_challenge_method") !== "S256") throw new OAuthError("invalid_request", "PKCE S256 est obligatoire.");
  if (!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) throw new OAuthError("invalid_request", "Code challenge PKCE invalide.");
  if (!isValidClientId(clientId)) throw new OAuthError("unauthorized_client", "Client OAuth invalide.", 403);
  if (!isAllowedRedirectUri(redirectUri)) throw new OAuthError("invalid_request", "URI de redirection non autorisée (HTTPS ou loopback requis).", 403);
  if (resource !== `${origin}/mcp`) throw new OAuthError("invalid_target", "Ressource MCP invalide.");
  const requestedScope = parameters.get("scope")?.trim() || SCOPE;
  if (requestedScope !== SCOPE) throw new OAuthError("invalid_scope", `Seule la portée ${SCOPE} est acceptée.`);
  if (CHATGPT_CLIENT_ID.test(clientId)) await validateChatGptRedirect(clientId, redirectUri);
  return { clientId, redirectUri, codeChallenge, state, resource, scope: SCOPE };
}

async function validateChatGptRedirect(clientId: string, redirectUri: string): Promise<void> {
  let document: unknown;
  try {
    const response = await fetch(clientId, { redirect: "error", signal: AbortSignal.timeout(5_000) });
    if (response.ok) document = await response.json();
  } catch {
    throw new OAuthError("temporarily_unavailable", "Les métadonnées OAuth de ChatGPT sont indisponibles.", 503);
  }
  const parsed = chatGptClientMetadata.safeParse(document);
  if (!parsed.success || parsed.data.client_id !== clientId || !parsed.data.redirect_uris.includes(redirectUri)) {
    throw new OAuthError("invalid_request", "URI de redirection non déclarée par ce client ChatGPT.", 403);
  }
}

function validateCodeExchange(
  payload: AuthorizationCodePayload,
  input: { clientId: string; redirectUri: string; resource: string; verifier: string },
): void {
  if (payload.clientId !== input.clientId || payload.redirectUri !== input.redirectUri || payload.resource !== input.resource) {
    throw new OAuthError("invalid_grant", "Authorization code context mismatch");
  }
  if (!verifyPkce(input.verifier, payload.codeChallenge)) throw new OAuthError("invalid_grant", "PKCE verification failed");
}

async function validateGw2Key(key: string): Promise<void> {
  const response = await fetch("https://api.guildwars2.com/v2/tokeninfo", {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new OAuthError("access_denied", "Cette clé API Guild Wars 2 est invalide ou inaccessible.", 401);
}

export function isValidClientId(clientId: string): boolean {
  return clientId.length > 0 && clientId.length <= 512 && /^[\x21-\x7E]+$/.test(clientId);
}

export function isAllowedRedirectUri(redirectUri: string): boolean {
  try {
    const url = new URL(redirectUri);
    if (url.hash !== "") return false;
    const allowlist = process.env.ALLOWED_REDIRECT_HOSTS?.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
    if (allowlist && allowlist.length > 0 && !allowlist.includes(url.hostname.toLowerCase())) {
      return false;
    }
    if (url.protocol === "https:") return Boolean(url.hostname);
    if (url.protocol === "http:") {
      return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

function required(parameters: URLSearchParams, name: string): string {
  const value = parameters.get(name)?.trim();
  if (!value) throw new OAuthError("invalid_request", `Missing ${name}`);
  return value;
}

function authorizationPage(oauth: Awaited<ReturnType<typeof validateAuthorizationRequest>>): string {
  const targetOrigin = new URL(oauth.redirectUri).origin;
  const hidden = Object.entries({
    response_type: "code", client_id: oauth.clientId, redirect_uri: oauth.redirectUri,
    code_challenge: oauth.codeChallenge, code_challenge_method: "S256", state: oauth.state,
    resource: oauth.resource, scope: oauth.scope,
  }).map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`).join("\n");
  return page("Connecter Guild Wars 2", `<h1>Connecter Guild Wars 2</h1><p>Collez une clé API créée sur votre compte ArenaNet. Elle sera chiffrée dans un jeton temporaire transmis à <strong>${escapeHtml(targetOrigin)}</strong> et ne sera pas enregistrée sur le serveur.</p><form method="post" action="/oauth/authorize">${hidden}<label for="gw2_key">Clé API Guild Wars 2</label><input id="gw2_key" name="gw2_key" type="password" required autocomplete="off" spellcheck="false"><button type="submit">Autoriser l’accès MCP</button></form><p class="small">La clé est validée directement auprès de l’API officielle Guild Wars 2.</p>`);
}

function errorPage(message: string): string {
  return page("Autorisation impossible", `<h1>Autorisation impossible</h1><p class="error">${escapeHtml(message)}</p><p>Vous pouvez fermer cette fenêtre et recommencer la connexion depuis votre client MCP.</p>`);
}

function page(title: string, content: string): string {
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>:root{font-family:system-ui,sans-serif;color-scheme:light dark}body{max-width:34rem;margin:10vh auto;padding:1.5rem;line-height:1.5}form{display:grid;gap:1rem}input,button{font:inherit;padding:.8rem;border-radius:.5rem;border:1px solid #888}button{cursor:pointer;font-weight:650}.small{font-size:.875rem;opacity:.7}.error{color:#c33}</style></head><body>${content}</body></html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

class OAuthError extends Error {
  constructor(readonly code: string, readonly description: string, readonly status = 400) {
    super(description);
  }
}
