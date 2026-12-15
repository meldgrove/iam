import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { hub } from "./stack.mjs";

// A disposable public AI client. No redirect leaves the browser test.
export async function connectApp({ req }) {
  const redirect = "https://client.example.invalid/callback";
  const registration = await req.post(hub + "/oauth/register", {
    data: { redirect_uris: [redirect], client_name: "Pilot", token_endpoint_auth_method: "none" },
  });
  assert.equal(registration.status(), 201);
  const { client_id } = await registration.json();
  const verifier = randomBytes(32).toString("base64url");
  const started = await req.get(hub + "/oauth/authorize", {
    params: {
      response_type: "code",
      client_id,
      redirect_uri: redirect,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: hub + "/mcp",
    },
    maxRedirects: 0,
  });
  assert.equal(started.status(), 302);
  const id = new URL(started.headers().location).searchParams.get("request");
  const consent = await req.post(hub + "/api/v1/agents/requests/" + id, {
    headers: { origin: hub },
    data: { approve: true },
  });
  assert.equal(consent.status(), 200);
  const code = new URL((await consent.json()).redirectUrl).searchParams.get("code");
  const response = await req.post(hub + "/oauth/token", {
    form: { client_id, grant_type: "authorization_code", code, code_verifier: verifier },
  });
  assert.equal(response.status(), 200);
  const { access_token, refresh_token } = await response.json();
  async function tools(status) {
    const result = await req.post(hub + "/mcp", {
      headers: {
        authorization: "Bearer " + access_token,
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      data: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    assert.equal(result.status(), status);
  }
  await tools(200);
  return async () => {
    await tools(401);
    const refresh = await req.post(hub + "/oauth/token", {
      form: { client_id, grant_type: "refresh_token", refresh_token },
    });
    assert.equal(refresh.status(), 400);
    assert.equal((await refresh.json()).error, "invalid_grant");
  };
}
