/** The whole Worker in the Workers runtime: signing in, and the MCP endpoint behind it. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { unstable_startWorker } from "wrangler";
import config from "../cloudflare.config.ts";

const PASSWORD = "correct horse battery";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
let origin: string;

before(async () => {
  const settings = config.worker;
  const { env } = settings;
  const text = Object.fromEntries(
    Object.entries(env).flatMap(([name, b]) => (b.type === "text" ? [[name, { type: "plain_text" as const, value: b.value }]] : [])),
  );
  worker = await unstable_startWorker({
    name: settings.name,
    entrypoint: settings.entrypoint,
    compatibilityDate: settings.compatibilityDate,
    compatibilityFlags: [...settings.compatibilityFlags],
    bindings: {
      ...text,
      OAUTH_KV: { type: "kv_namespace", id: "test" },
      SIGN_IN_LIMIT: { type: "ratelimit", namespace_id: env.SIGN_IN_LIMIT.namespace, simple: env.SIGN_IN_LIMIT.simple },
      OWNER_PASSWORD: { type: "plain_text", value: PASSWORD },
    },
    dev: { persist: false, server: { port: 0 }, inspector: false, logLevel: "error" },
  });
  await worker.ready;
  origin = (await worker.url).origin;
});
after(() => worker.dispose());

const send = (path: string, init?: RequestInit) => fetch(new URL(path, origin), { redirect: "manual", ...init });
const form = (values: Record<string, string>, headers = {}) => ({ method: "POST", headers, body: new URLSearchParams(values) });
const verifier = "v".repeat(50);

async function register(redirect = CALLBACK) {
  const response = await send("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "<b>Claude</b>", redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
  });
  assert.equal(response.status, 201);
  const { client_id } = (await response.json()) as { client_id: string };
  return `/authorize?${new URLSearchParams({
    response_type: "code", client_id, redirect_uri: redirect, state: "s1", scope: "cookidoo",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    resource: `${origin}/mcp`,
  })}`;
}

async function open(address: string, from = "1.1.1.1") {
  const response = await send(address);
  const page = await response.text();
  return {
    response,
    page,
    headers: { Cookie: response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "), "CF-Connecting-IP": from },
    handle: /name="handle" value="([^"]+)"/.exec(page)?.[1] ?? "",
  };
}

const mcp = (token: string, method: string, params = {}) =>
  send("/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

test("without a token the server only says where to sign in", async () => {
  const response = await mcp("nope", "tools/list");
  assert.equal(response.status, 401);
  const metadata = /resource_metadata="([^"]+)"/.exec(response.headers.get("WWW-Authenticate") ?? "")?.[1];
  assert.ok(metadata);
  const { resource } = (await (await fetch(metadata)).json()) as { resource: string };
  assert.equal(resource, `${origin}/mcp`);
});

test("the owner signs in and the tools work", async () => {
  const address = await register();
  const { page, headers, handle, response } = await open(address);
  assert.equal(response.status, 200);
  assert.ok(!page.includes("<b>Claude</b>"), "the app's name must be escaped");
  assert.match(response.headers.get("Content-Security-Policy") ?? "", /frame-ancestors 'none'/);

  const allowed = await send(address, form({ handle, password: PASSWORD, decision: "approve" }, headers));
  assert.equal(allowed.status, 302, await allowed.text());
  const target = new URL(allowed.headers.get("Location")!);
  assert.equal(target.origin + target.pathname, CALLBACK);
  assert.equal(target.searchParams.get("state"), "s1");

  const client_id = new URL(address, origin).searchParams.get("client_id")!;
  const code = target.searchParams.get("code")!;
  const exchange = { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id, code_verifier: verifier };
  const tokens = (await (await send("/oauth/token", form(exchange))).json()) as Record<string, string>;
  assert.ok(tokens.refresh_token, JSON.stringify(tokens));

  const initialize = await mcp(tokens.access_token, "initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" },
  });
  assert.equal(((await initialize.json()) as any).result.serverInfo.name, "cookidoo-mcp-server");
  const list = (await (await mcp(tokens.access_token, "tools/list")).json()) as any;
  assert.equal(list.result.tools.length, 32);
  const prompt = (await (
    await mcp(tokens.access_token, "prompts/get", { name: "create_thermomix_recipe", arguments: { dish: "Caldo verde" } })
  ).json()) as any;
  assert.match(prompt.result.messages[0].content.text, /"Caldo verde"/);
  const call = (await (await mcp(tokens.access_token, "tools/call", { name: "clear_shopping_list", arguments: {} })).json()) as any;
  assert.equal(call.result.isError, true);
});

test("a wrong password, a missing cookie and Deny give no access", async () => {
  const address = await register();
  const first = await open(address, "2.2.2.2");
  const wrong = await send(address, form({ handle: first.handle, password: "wrong", decision: "approve" }, first.headers));
  assert.equal(wrong.status, 401);
  assert.match(await wrong.text(), /not right/);

  const second = await open(address, "2.2.2.2");
  const noCookie = { "CF-Connecting-IP": "2.2.2.2" };
  const forged = await send(address, form({ handle: second.handle, password: PASSWORD, decision: "approve" }, noCookie));
  assert.equal(forged.status, 400);

  const denied = await send(address, form({ handle: second.handle, decision: "deny" }, second.headers));
  assert.match(denied.headers.get("Location") ?? "", /error=access_denied/);
});

test("guessing is slowed down, even with the right password", async () => {
  const address = await register();
  const { headers, handle } = await open(address, "3.3.3.3");
  const statuses = [];
  for (let i = 0; i < 6; i++)
    statuses.push((await send(address, form({ handle, password: `guess ${i}`, decision: "approve" }, headers))).status);
  assert.equal(statuses.at(-1), 429);
  assert.equal((await send(address, form({ handle, password: PASSWORD, decision: "approve" }, headers))).status, 429);
});

test("apps on other sites can't ask for access", async () => {
  const { response, handle } = await open(await register("https://evil.example/callback"));
  assert.equal(response.status, 403);
  assert.equal(handle, "");
});
