/**
 * The Worker: a remote MCP server at /mcp, behind an OAuth sign-in that only the owner can pass.
 */
import {
  AuthorizationError, CimdFetchError, OAuthProvider, type ConsentDescription, type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema, GetPromptRequestSchema, JSONRPCMessageSchema, ListPromptsRequestSchema, ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { Cookidoo, sha256, ToolError } from "./cookidoo.ts";
import generated from "./generated.json" with { type: "json" };
import { RecipeSchema } from "./recipes.ts";
import { callTool, checkArguments } from "./tools.ts";

interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  SIGN_IN_LIMIT: RateLimit;
  /** Secrets, see README.md */
  COOKIDOO_EMAIL: string;
  COOKIDOO_PASSWORD: string;
  OWNER_PASSWORD: string;
  COOKIDOO_COUNTRY: string;
  COOKIDOO_LANGUAGE: string;
  COOKIDOO_DEVICE?: string;
  TIME_ZONE: string;
  /** Hosts that may receive access after signing in, separated by commas */
  ALLOWED_CLIENT_HOSTS: string;
}

const SCOPE = "cookidoo";
const MIN_PASSWORD_LENGTH = 16;

// The schemas prepare themselves on first use. Use them once while the Worker starts, which has
// its own time allowance, so that the first request stays within the free plan's 10 ms of CPU.
{
  const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: {} } };
  JSONRPCMessageSchema.safeParse(call);
  CallToolRequestSchema.safeParse(call);
  ListToolsRequestSchema.safeParse({ method: "tools/list" });
  const settings = [{ time: 60, speed: "1" }];
  RecipeSchema.safeParse({ name: "x", ingredients: ["x"], steps: ["x", { text: "{settings}", settings }] });
  for (const tool of generated.tools) if (!("required" in tool.inputSchema)) checkArguments(tool.inputSchema, {});
}

// --- MCP -------------------------------------------------------------------------------------

function mcpServer(env: Env): Server {
  const server = new Server(
    { name: "cookidoo-mcp-server", version: generated.version },
    { capabilities: { tools: {}, prompts: {} }, instructions: generated.instructions },
  );
  const api = () => {
    if (!env.COOKIDOO_EMAIL || !env.COOKIDOO_PASSWORD)
      throw new ToolError("The server has no Cookidoo login: set the COOKIDOO_EMAIL and COOKIDOO_PASSWORD secrets.");
    return new Cookidoo(
      {
        email: env.COOKIDOO_EMAIL,
        password: env.COOKIDOO_PASSWORD,
        country: env.COOKIDOO_COUNTRY,
        language: env.COOKIDOO_LANGUAGE,
        device: env.COOKIDOO_DEVICE?.toUpperCase(),
      },
      env.OAUTH_KV,
    );
  };
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: generated.tools as never }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: env.TIME_ZONE }).format(new Date());
    return callTool(api, params.name, params.arguments ?? {}, today);
  });
  server.setRequestHandler(ListPromptsRequestSchema, () => ({
    prompts: [
      {
        name: "create_thermomix_recipe",
        description: "Guided workflow to write a Thermomix recipe for a dish and upload it to Cookidoo.",
        arguments: [
          { name: "dish", description: 'The dish to create, e.g. "Creamy mushroom risotto"', required: true },
          { name: "language", description: 'Language of the prompt: "en", "fr", "de" or "pt"' },
        ],
      },
    ],
  }));
  server.setRequestHandler(GetPromptRequestSchema, ({ params }) => {
    if (params.name !== "create_thermomix_recipe") throw new Error(`Unknown prompt: ${params.name}`);
    const { dish = "", language = env.COOKIDOO_LANGUAGE } = params.arguments ?? {};
    const prompts = generated.prompts as Record<string, string>;
    const text = (prompts[language.toLowerCase().slice(0, 2)] ?? prompts.en).replace(/\[[^\]]*\]/, () => `"${dish}"`);
    return { messages: [{ role: "user" as const, content: { type: "text" as const, text } }] };
  });
  return server;
}

/** Changes with the owner password, so that a new password ends every existing sign-in. */
const passwordMark = async (env: Env) =>
  [...(await sha256(`sign-in:${env.OWNER_PASSWORD}`))].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");

const mcpHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { mark } = (ctx as unknown as { props: { mark?: string } }).props;
    if (!env.OWNER_PASSWORD || mark !== (await passwordMark(env)))
      return new Response("The owner password has changed: sign in again.", {
        status: 401,
        headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' },
      });
    // Stateless: every call is one POST with one JSON answer, so there is no stream to open
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await mcpServer(env).connect(transport);
    return transport.handleRequest(request);
  },
};

// --- Sign-in ---------------------------------------------------------------------------------

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const html = (title: string, body: string) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 12vh auto; padding: 0 1.25rem; }
  h1 { font-size: 1.35rem; line-height: 1.3; }
  label { display: block; margin-top: 1.5rem; }
  input { box-sizing: border-box; width: 100%; font: inherit; padding: .6rem; margin-top: .3rem; }
  button { font: inherit; padding: .6rem 1.2rem; margin: 1.2rem .5rem 0 0; cursor: pointer; }
  .error { border-left: 3px solid #d33; padding-left: .8rem; }
</style>
${body}
</html>`;

const plainPage = (title: string, message: string, status: number) =>
  new Response(html(title, `<h1>${title}</h1><p>${escape(message)}</p>`), {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    },
  });

function signInPage(client: ConsentDescription, handle: string, error?: string): string {
  const source = client.clientDomain
    ? `Published by <strong>${escape(client.clientDomain)}</strong>.`
    : "This app's name is not verified.";
  const local = client.redirectIsLoopback
    ? "<p><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>"
    : "";
  return html(
    "Sign in to Cookidoo MCP",
    `<h1>Let ${escape(client.clientName)} use your Cookidoo account?</h1>
<p>It will be able to read and change your recipes, shopping list, meal plan and collections.</p>
<p>${source} Access will be sent to <strong>${escape(client.redirectHost)}</strong>.</p>
${local}${error ? `<p class="error" role="alert">${escape(error)}</p>` : ""}
<form method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <label>Owner password
    <input type="password" name="password" autocomplete="current-password" autofocus>
  </label>
  <button name="decision" value="approve">Allow</button><button name="decision" value="deny" formnovalidate>Deny</button>
</form>`,
  );
}

async function samePassword(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  return a.reduce((difference, byte, i) => difference | (byte ^ b[i]), 0) === 0;
}

async function authorize(request: Request, env: Env): Promise<Response> {
  if (!env.OWNER_PASSWORD || env.OWNER_PASSWORD.length < MIN_PASSWORD_LENGTH)
    return plainPage(
      "Not set up yet",
      `Set the OWNER_PASSWORD secret of this Worker to at least ${MIN_PASSWORD_LENGTH} characters.`,
      503,
    );
  const oauth = env.OAUTH_PROVIDER;

  /** The page, for the request in this address. */
  const show = async (error?: string, status = 200) => {
    const authRequest = await oauth.parseAuthRequest(new Request(request.url, { headers: request.headers }));
    const client = await oauth.describeConsent(authRequest);
    const host = client.redirectHost.replace(/:\d+$/, "");
    if (!client.redirectIsLoopback && !env.ALLOWED_CLIENT_HOSTS.split(",").some((h) => h.trim() === host))
      return plainPage("App not allowed", `This server does not give access to ${host}.`, 403);
    const consent = await oauth.beginConsent(authRequest);
    consent.headers.set("Content-Type", "text/html; charset=utf-8");
    return new Response(signInPage(client, consent.handle, error), { status, headers: consent.headers });
  };

  try {
    if (request.method === "GET") return await show();
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });

    const form = await request.formData();
    const handle = String(form.get("handle"));
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const address = request.headers.get("CF-Connecting-IP") ?? "local";
    const { success } = await env.SIGN_IN_LIMIT.limit({ key: address });
    if (!success) return await show("Too many attempts. Wait a minute, then try again.", 429);
    if (!(await samePassword(String(form.get("password") ?? ""), env.OWNER_PASSWORD)))
      return await show("That password is not right.", 401);

    const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: "owner",
      metadata: {},
      scope: approved.request.scope,
      props: { mark: await passwordMark(env) },
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return plainPage("Sign-in failed", error.description, 400);
    if (error instanceof CimdFetchError) return plainPage("Sign-in failed", "This app could not be verified.", 400);
    throw error;
  }
}

const pages = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname, origin } = new URL(request.url);
    if (pathname === "/authorize") return authorize(request, env);
    if (pathname === "/")
      return plainPage("Cookidoo MCP server", `Add ${origin}/mcp as a custom connector in Claude.`, 200);
    return new Response("Not found", { status: 404 });
  },
};

const DAY = 24 * 60 * 60;
/** One provider per address, so that the Worker's address needs no configuration. */
const providers = new Map<string, OAuthProvider<Env>>();

function provider(origin: string): OAuthProvider<Env> {
  let found = providers.get(origin);
  if (!found) {
    found = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcpHandler as never,
      defaultHandler: pages as never,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: [SCOPE, "offline_access"],
      requiredScopes: [SCOPE],
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin] },
      // Stay signed in while it is used at least every 90 days
      refreshTokenIdleTTL: 90 * DAY,
    });
    providers.set(origin, found);
  }
  return found;
}

export default {
  fetch: (request, env, ctx) => provider(new URL(request.url).origin).fetch(request, env, ctx),
} satisfies ExportedHandler<Env>;
