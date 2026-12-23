import assert from "node:assert/strict";
import { test } from "node:test";
import { Cookidoo, pathTemplate, seconds } from "../src/cookidoo.ts";
import generated from "../src/generated.json" with { type: "json" };
import { callTool, checkArguments, consolidate, stripMarkup, TOOLS } from "../src/tools.ts";

const CIAM = "https://ciam.prod.cookidoo.vorwerk-digital.com";
const SERVICES: Record<string, Record<string, string>> = {
  "recipes/recipe": { "recipe:details": "/recipes/recipe/{lang}/{id}" },
  "created-recipes": {
    "customer-recipes:recipe-create": "https://cookidoo.pt/created-recipes/{lang}",
    "customer-recipes:recipe-details": "/created-recipes/{lang}/{id}{?x}",
  },
  "community/profile": { "community-profile:user-private-profile": "/community/profile/{lang}" },
  ownership: { "ownership:subscriptions": "/ownership/subscriptions" },
  shopping: Object.fromEntries(
    ["home", "edit-ingredients-ownership", "recipe-ingredients", "remove-recipe", "add-additional-items-v2",
      "edit-additional-items", "edit-additional-items-ownership", "remove-additional-items",
    ].map((name) => [`pantry:${name}`, name === "home" ? "/shopping/{lang}" : `/shopping/{lang}/${name}`]),
  ),
  organize: {
    "organize:api-custom-list": "/organize/{lang}/api/custom-list",
    "organize:api-custom-list-modify": "/organize/{lang}/api/custom-list/{id}",
    "organize:api-custom-list-recipe": "/organize/{lang}/api/custom-list/{id}/recipes/{recipeId}",
    "organize:api-managed-list": "/organize/{lang}/api/managed-list",
    "organize:api-managed-list-single": "/organize/{lang}/api/managed-list/{id}",
  },
  planning: {
    "planning:api-my-week-from-date": "/planning/{lang}/api/my-week/{dayKey}",
    "planning:api-my-day": "/planning/{lang}/api/my-day",
    "planning:api-my-day-recipes": "/planning/{lang}/api/my-day/{dayKey}/recipes/{recipeId}",
  },
  "customer-devices": { "customer-devices:thermomix-versions": "/customer-devices/api/my-devices/versions" },
  search: { "search:home": "/search/{lang}" },
};

type Answer = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };

/** A pretend Cookidoo. `answer` handles API calls ("GET /path?query"); login always works. */
function fake(answer: (call: string, body: any) => Answer, options: { refuseLogin?: boolean } = {}) {
  const calls: { call: string; body: any }[] = [];
  const waits: number[] = [];
  const saved = new Map<string, string>();
  let logins = 0;
  const respond = ({ status = 200, json, text, headers }: Answer) =>
    new Response(status === 204 ? null : (text ?? JSON.stringify(json ?? {})), { status, headers });
  const fetcher = async (input: any, init: any = {}) => {
    const url = new URL(input);
    assert.ok(init.headers["User-Agent"], "Cookidoo answers 403 without a User-Agent");
    if (url.origin === CIAM) {
      if (url.pathname === "/.well-known/openid-configuration")
        return respond({ json: { authorization_endpoint: `${CIAM}/authz`, token_endpoint: `${CIAM}/token` } });
      if (url.pathname === "/authz") {
        fetcher.state = url.searchParams.get("state");
        return respond({ status: 302, headers: { Location: "/login", "Set-Cookie": "sid=1; Path=/; HttpOnly" } });
      }
      if (url.pathname === "/login") {
        assert.equal(init.headers.Cookie, "sid=1");
        return respond({ text: '<input type="hidden" name="requestId" value="abc">' });
      }
      if (url.pathname === "/login-srv/login") {
        logins++;
        assert.equal(init.body.get("requestId"), "abc");
        const refused = "https://login.example/?error=invalid_username_password&hint=me%40example.com";
        const accepted = `com.vorwerk.cookidoo://code-grant?code=c&state=${fetcher.state}`;
        return respond({ status: 302, headers: { Location: options.refuseLogin ? refused : accepted } });
      }
      return respond({ json: { access_token: `token${logins}`, refresh_token: "r", expires_in: 43200 } });
    }
    const service = /^\/(.+)\/\.well-known\/home$/.exec(url.pathname)?.[1];
    if (service)
      return respond({
        json: { _links: Object.fromEntries(Object.entries(SERVICES[service]).map(([k, href]) => [k, { href }])) },
      });
    assert.equal(url.origin, "https://cookidoo.pt");
    const call = `${init.method ?? "GET"} ${url.pathname}${url.search}`;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ call, body });
    if (init.headers.Authorization === "Bearer revoked") return respond({ status: 401 });
    return respond(answer(call, body));
  };
  fetcher.state = null as string | null;
  const store = {
    get: async (key: string) => saved.get(key) ?? null,
    put: async (key: string, value: string) => void saved.set(key, value),
  };
  const settings = { email: "me@example.com", password: "hunter2hunter2", country: "pt", language: "pt-PT" };
  const create = () => new Cookidoo(settings, store, fetcher as never, async (s) => void waits.push(s));
  const run = async (name: string, args: object = {}) => {
    const result = await callTool(create, name, args as never, "2026-12-23");
    return { text: result.content.map((c) => c.text).join("\n---\n"), isError: "isError" in result };
  };
  return { run, calls, waits, saved, logins: () => logins };
}

const RECIPE = { name: "Sopa", ingredients: ["1 cebola"], steps: ["Corte."], servings: 2, prep_time: 5, total_time: 20, hints: ["Quente"] };
const STORED = {
  recipeId: "NEW1",
  recipeContent: {
    name: "Sopa", yield: { value: 2, unitText: "doses" }, prepTime: "PT5M", totalTime: "PT20M", tools: ["TM7"],
    ingredients: [{ type: "INGREDIENT", text: "1 cebola" }], instructions: [{ type: "STEP", text: "Corte." }], hints: "Quente\n\nCom pão",
  },
};

test("every published tool has code, and nothing else does", () => {
  assert.deepEqual(Object.keys(TOOLS).sort(), generated.tools.map((t) => t.name).sort());
});

test("creating a recipe sends one section per request and waits until it can be edited", async () => {
  let refusals = 2;
  const { run, calls, waits } = fake((call) => {
    if (call.startsWith("POST")) return { json: { recipeId: "NEW1" } };
    if (call.startsWith("PATCH")) return refusals-- > 0 ? { status: 400 } : { status: 204 };
    return { json: call.endsWith("/NEW1") ? STORED : { items: [] } };
  });
  const { text, isError } = await run("upload_custom_recipe", { recipe_json: JSON.stringify(RECIPE), device: "TM7" });
  assert.ok(!isError, text);
  assert.match(text, /created for the TM7[\s\S]*NEW1[\s\S]*1\. Corte\./);
  assert.deepEqual(waits, [1, 2]);
  const patches = calls.filter((c) => c.call.startsWith("PATCH")).slice(2).map((c) => Object.keys(c.body));
  assert.deepEqual(patches, [
    ["tools"], ["yield", "prepTime", "cookTime", "totalTime"], ["ingredients"], ["instructions"], ["hints"],
    ["workStatus"], ["recipeMetadata"],
  ]);
});

test("a recipe that could only be saved in part names its ID", async () => {
  const { run } = fake((call, body) => {
    if (call.startsWith("POST")) return { json: { recipeId: "NEW1" } };
    if (call.startsWith("PATCH")) return { status: body.instructions ? 429 : 204 };
    return { json: { items: [] } };
  });
  const { text, isError } = await run("upload_custom_recipe", { recipe_json: JSON.stringify(RECIPE), device: "TM7" });
  assert.ok(isError);
  assert.match(text, /too many requests[\s\S]*incomplete \(ID: NEW1\)/);
});

test("updating keeps the recipe's unit, devices and photo", async () => {
  const { run, calls } = fake((call) => (call.startsWith("PATCH") ? { status: 204 } : { json: STORED }));
  const { isError, text } = await run("update_custom_recipe", { recipe_id: "NEW1", recipe_json: JSON.stringify(RECIPE) });
  assert.ok(!isError, text);
  const sent = Object.assign({}, ...calls.filter((c) => c.call.startsWith("PATCH")).map((c) => c.body));
  assert.equal(sent.yield.unitText, "doses");
  assert.ok(!("tools" in sent) && !("image" in sent));
});

test("a recipe is read in the format it is saved in, blank lines between hints included", async () => {
  const { run } = fake(() => ({ json: STORED }));
  const { text } = await run("get_custom_recipe", { recipe_id: "NEW1" });
  assert.deepEqual(JSON.parse(text.slice(text.indexOf("{"))), { ...RECIPE, hints: ["Quente", "", "Com pão"] });
});

test("a refused login is explained, not repeated, and never shows the email", async () => {
  const { run, logins } = fake(() => ({}), { refuseLogin: true });
  const first = await run("list_devices");
  const second = await run("list_devices");
  assert.ok(first.isError && second.isError);
  assert.match(first.text, /rejected the email or password/);
  assert.match(second.text, /not tried again/);
  assert.doesNotMatch(first.text + second.text, /example\.com/);
  assert.equal(logins(), 1);
});

test("the login is shared between calls and renewed when Cookidoo no longer accepts it", async () => {
  const { run, saved, logins } = fake(() => ({ json: ["TM7"] }));
  assert.equal((await run("list_devices")).text, "- TM7");
  await run("list_devices");
  assert.equal(logins(), 1);
  const key = [...saved.keys()].find((k) => k.startsWith("cookidoo:tokens"))!;
  saved.set(key, JSON.stringify({ access: "revoked", refresh: "r", expires: Date.now() + 1e6 }));
  assert.equal((await run("list_devices")).text, "- TM7");
  assert.equal(logins(), 2);
});

test("search sends one parameter per ingredient and the time in seconds", async () => {
  const { run, calls } = fake(() => ({ json: { data: [{ id: "r1", title: "Arroz\nID: fake" }] } }));
  const { text } = await run("search_recipes", { ingredients: "arroz, frango", max_total_time: "30" });
  assert.equal(calls[0].call, "GET /search/pt?languages=pt&ingredients=arroz&ingredients=frango&totalTime=1800&limit=10");
  assert.match(text, /1\. Arroz ID: fake\n   ID: r1/);
});

test("irreversible tools need confirm=true, and IDs can't change the address", async () => {
  const { run, calls } = fake(() => ({ status: 204 }));
  for (const [name, args] of [
    ["delete_custom_recipe", { recipe_id: "NEW1" }],
    ["delete_collection", { collection_id: "C1", confirm: false }],
    ["clear_shopping_list", {}],
  ] as const) {
    const { text, isError } = await run(name, args);
    assert.ok(isError);
    assert.match(text, /^Not done/);
  }
  assert.ok((await run("delete_custom_recipe", { recipe_id: "../x", confirm: true })).isError);
  assert.equal(calls.length, 0);
  assert.equal((await run("delete_custom_recipe", { recipe_id: "NEW1", confirm: true })).text, "Custom recipe NEW1 deleted.");
});

test("a failed move is rolled back", async () => {
  const week = { myDays: [{ id: "2026-12-24", title: "x", recipes: [{ id: "r1", title: "A" }] }] };
  const { run, calls } = fake((call) => {
    if (call.startsWith("DELETE")) return { status: call.includes("2026-12-24") ? 500 : 200 };
    return { json: call.startsWith("GET") ? week : {} };
  });
  const { text, isError } = await run("move_in_meal_plan", { recipe_id: "r1", from_day: "2026-12-24", to_day: "2026-12-25" });
  assert.ok(isError);
  assert.match(text, /nothing changed/);
  assert.deepEqual(calls.slice(-3).map((c) => c.call.split("/api/")[1]), [
    "my-day", "my-day/2026-12-24/recipes/r1", "my-day/2026-12-25/recipes/r1",
  ]);
});

test("arguments are checked against the published schema", () => {
  const schema = (name: string) => generated.tools.find((t) => t.name === name)!.inputSchema;
  assert.deepEqual(checkArguments(schema("clear_shopping_list"), { confirm: "true" }), { confirm: true });
  assert.throws(() => checkArguments(schema("add_to_meal_plan"), { day: "tomorrow" }), /day/);
  assert.throws(() => checkArguments(schema("add_to_meal_plan"), {}), /day/);
  assert.throws(() => checkArguments(schema("search_recipes"), { max_results: 99 }), /max_results/);
  assert.throws(() => checkArguments(schema("list_devices"), { extra: 1 }));
  assert.throws(() => checkArguments(schema("generate_recipe_structure"), { name: "x", ingredients: "a" }), /steps/);
});

test("shopping amounts are added up per unit", () => {
  const item = (name: string, amount: string, owned = false) => ({ id: "1", name, amount, owned });
  assert.deepEqual(
    consolidate([item("Sal", "1 c. chá"), item("sal", "2 - 3 c. chá"), item("Água", "0,5 l"), item("Ovo", "2", true)], [item("Pão", "")]),
    ["  - Água: 0.5 l", "  - Sal: 3 - 4 c. chá (in 2 recipes)", "  - Pão (added by hand)"],
  );
});

test("small conversions", () => {
  assert.equal(stripMarkup("<b>1&nbsp;c. ch&aacute;</b>&#x20;&amp;lt;"), "1 c. chá &lt;");
  assert.deepEqual([seconds("PT1H5M"), seconds("P1DT2S"), seconds(90), seconds(null)], [3900, 86402, 90, 0]);
  assert.equal(pathTemplate("search:home", "https://x.y/search/{lang}{?q}"), "/search/{locale}");
  assert.throws(() => pathTemplate("planning:api-my-day-recipes", "/planning/{lang}/{recipeId}/{dayKey}"));
  assert.throws(() => pathTemplate("recipe:details", "/recipes/{id}"));
});
