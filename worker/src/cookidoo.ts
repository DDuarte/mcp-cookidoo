/**
 * Cookidoo client: login, endpoint discovery and API calls. A port of the parts of
 * cookidoo-api (https://github.com/miaucl/cookidoo-api, MIT, see NOTICE) and cookidoo_service.py that the
 * tools use.
 */
import generated from "./generated.json" with { type: "json" };
import {
  BUILTIN_CATALOG, DEFAULT_DEVICE, DEVICES, parseEditorHtml, parseScalableServings, parseServingVariants,
  toCookidooStep, type Catalog, type Device, type Json, type Recipe,
} from "./recipes.ts";

/** The parts of a Workers KV namespace used here (tests pass a Map-backed one). */
export interface Store {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface Settings {
  email: string;
  password: string;
  country: string;
  language: string;
  device?: string;
}

/** An error whose message is meant for the user. */
export class ToolError extends Error {}
class AuthError extends Error {}
export class HttpError extends Error {
  readonly status: number;
  constructor(operation: string, status: number) {
    super(
      status === 429
        ? `${operation}: Cookidoo is receiving too many requests (429). Wait two minutes, then try again`
        : `${operation}: Cookidoo returned ${status}`,
    );
    this.status = status;
  }
}

const CIAM = "https://ciam.prod.cookidoo.vorwerk-digital.com";
// The Cookidoo mobile app's public client (no secret; PKCE)
const CLIENT_ID = "mobile-android";
const REDIRECT_URI = "com.vorwerk.cookidoo://code-grant";
// Cookidoo answers 403 without a User-Agent, and a Worker's fetch sends none by itself
const USER_AGENT = "cookidoo-mcp-worker/1.0";
const CUSTOM_RECIPE = "application/vnd.vorwerk.customer-recipe.full+json";
const CUSTOM_LIST = "application/vnd.vorwerk.organize.custom-list.mobile+json";
const MANAGED_LIST = "application/vnd.vorwerk.organize.managed-list.mobile+json";
const MAX_HTML = 2 * 1024 * 1024;

/** Link relation → the service that lists it and the variables of its path, in order. */
const RELATIONS: Record<string, [service: string, ...variables: string[]]> = {
  "recipe:details": ["recipes/recipe", "language", "id"],
  "customer-recipes:recipe-create": ["created-recipes", "language"],
  "customer-recipes:recipe-details": ["created-recipes", "language", "id"],
  "community-profile:user-private-profile": ["community/profile", "language"],
  "ownership:subscriptions": ["ownership"],
  "pantry:home": ["shopping", "language"],
  "pantry:edit-ingredients-ownership": ["shopping", "language"],
  "pantry:recipe-ingredients": ["shopping", "language"],
  "pantry:remove-recipe": ["shopping", "language"],
  "pantry:add-additional-items-v2": ["shopping", "language"],
  "pantry:edit-additional-items": ["shopping", "language"],
  "pantry:edit-additional-items-ownership": ["shopping", "language"],
  "pantry:remove-additional-items": ["shopping", "language"],
  "organize:api-custom-list": ["organize", "language"],
  "organize:api-custom-list-modify": ["organize", "language", "id"],
  "organize:api-custom-list-recipe": ["organize", "language", "id", "recipe"],
  "organize:api-managed-list": ["organize", "language"],
  "organize:api-managed-list-single": ["organize", "language", "id"],
  "planning:api-my-week-from-date": ["planning", "language", "day"],
  "planning:api-my-day": ["planning", "language"],
  "planning:api-my-day-recipes": ["planning", "language", "day", "recipe"],
  "customer-devices:thermomix-versions": ["customer-devices"],
  "search:home": ["search", "locale"],
};
/** Cookidoo's own variable names, to notice when a path's variables change places. */
const VARIABLE_NAMES: Record<string, string[]> = {
  lang: ["language", "locale"],
  id: ["id"],
  dayKey: ["day"],
  recipeId: ["recipe"],
};

/** Turn a discovered link into "/path/{ours}", or throw if its variables don't match ours. */
export function pathTemplate(relation: string, href: string): string {
  const variables = RELATIONS[relation].slice(1);
  const path = href.replace(/^https?:\/\/[^/]+/, "").replace(/\{[?&].*$/, "");
  let index = 0;
  const template = path.replace(/\{(\/?)([A-Za-z0-9_]+)\}/g, (_, slash: string, name: string) => {
    const ours = variables[index++];
    if (!ours || (VARIABLE_NAMES[name] && !VARIABLE_NAMES[name].includes(ours))) index = NaN;
    return `${slash}{${ours}}`;
  });
  if (index !== variables.length) throw new Error(`Cookidoo changed the address of "${relation}"`);
  return template.startsWith("/") ? template : `/${template}`;
}

/** Cookies of one login, per host (a Worker's fetch keeps none). */
class Cookies {
  private jar: { name: string; value: string; domain: string; hostOnly: boolean }[] = [];

  store(url: URL, response: Response) {
    for (const header of response.headers.getSetCookie()) {
      const [pair, ...attributes] = header.split(";");
      const at = pair.indexOf("=");
      if (at < 1) continue;
      const name = pair.slice(0, at).trim();
      const given = attributes.map((a) => /^\s*domain\s*=\s*\.?(.+?)\s*$/i.exec(a)?.[1]).find(Boolean)?.toLowerCase();
      if (given && url.hostname !== given && !url.hostname.endsWith(`.${given}`)) continue;
      const domain = given ?? url.hostname;
      this.jar = this.jar.filter((c) => c.name !== name || c.domain !== domain);
      const expired = attributes.some((a) => /^\s*max-age\s*=\s*(0|-\d+)\s*$/i.test(a));
      if (!expired) this.jar.push({ name, value: pair.slice(at + 1).trim(), domain, hostOnly: !given });
    }
  }

  header(url: URL): Record<string, string> {
    const matching = this.jar.filter(
      (c) => url.hostname === c.domain || (!c.hostOnly && url.hostname.endsWith(`.${c.domain}`)),
    );
    return matching.length ? { Cookie: matching.map((c) => `${c.name}=${c.value}`).join("; ") } : {};
  }
}

interface Tokens {
  access: string;
  refresh: string | null;
  expires: number;
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const random = (length: number) => base64url(crypto.getRandomValues(new Uint8Array(length)));
export const sha256 = async (value: string) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
const sleep = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

interface Request {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path?: Record<string, string>;
  query?: [string, string][];
  body?: unknown;
  accept?: string;
}

/**
 * Fields Cookidoo accepts together in one PATCH of a custom recipe: one group per section of its
 * web editor. A PATCH with fields of two groups gets a 400. Found by glennbech:
 * https://github.com/alexandrepa/mcp-cookidoo/pull/16
 */
export function patchParts(recipe: Recipe, language: string, unitText: string): Json[] {
  const active = recipe.prep_time * 60;
  const total = recipe.total_time * 60;
  return [
    { name: recipe.name },
    { yield: { value: recipe.servings, unitText }, prepTime: active, cookTime: total - active, totalTime: total },
    { ingredients: recipe.ingredients.map((text) => ({ type: "INGREDIENT", text })) },
    { instructions: recipe.steps.map((step) => toCookidooStep(step, language)) },
    { hints: (recipe.hints ?? []).join("\n") },
  ];
}

/** Seconds in an ISO 8601 duration, or a number of seconds. */
export function seconds(value: unknown): number {
  if (typeof value === "number") return Math.trunc(value);
  const match = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(String(value ?? ""));
  if (!match) return 0;
  const [weeks, days, hours, minutes, secs] = match.slice(1).map((n) => Number(n ?? 0));
  return Math.trunc(((weeks * 7 + days) * 24 + hours) * 3600 + minutes * 60 + secs);
}

export interface CustomRecipe {
  id: string;
  name: string;
  servings: number;
  unitText: string;
  activeTime: number;
  totalTime: number;
  ingredients: string[];
  steps: unknown[];
  hints: string[];
  tools: string[];
}
export interface Item {
  id: string;
  name: string;
  amount: string;
  owned: boolean;
}
export interface Collection {
  id: string;
  name: string;
  description: string | null;
  chapters: { name: string; recipes: { id: string; name: string }[] }[];
}
export interface PlannedDay {
  id: string;
  title: string;
  recipes: { id: string; name: string; custom: boolean }[];
  customIds: string[];
}

export function amountOf(source: Json): string {
  const q = source.quantity;
  const quantity = !q ? "" : q.value ? String(q.value) : q.from && q.to ? `${q.from} - ${q.to}` : "";
  return q && source.unitNotation ? `${quantity} ${source.unitNotation}`.trim() : quantity;
}
const itemOf = (raw: Json): Item => ({
  id: raw.id,
  name: raw.ingredientNotation ?? raw.name,
  amount: amountOf(raw),
  owned: Boolean(raw.isOwned),
});
const collectionOf = (raw: Json): Collection => ({
  id: raw.id,
  name: raw.title,
  description: raw.description ?? null,
  chapters: raw.chapters.map((c: Json) => ({
    name: c.title,
    recipes: c.recipes.map((r: Json) => ({ id: r.id, name: r.title })),
  })),
});
const dayOf = (raw: Json): PlannedDay => ({
  id: raw.id,
  title: raw.title,
  recipes: [
    ...raw.recipes.map((r: Json) => ({ id: r.id, name: r.title, custom: false })),
    ...(raw.customerRecipes ?? []).map((r: Json) => ({ id: r.id, name: r.title, custom: true })),
  ],
  customIds: raw.customerRecipeIds ?? [],
});
export function customRecipeOf(raw: Json): CustomRecipe {
  const c = raw.recipeContent;
  const size = c.recipeYield ?? c.yield ?? {};
  const strings = (list: unknown): string[] =>
    (Array.isArray(list) ? list : []).map((i) => (typeof i === "string" ? i : i?.text)).filter((t) => typeof t === "string");
  const steps = c.instructions?.length ? c.instructions : c.recipeInstructions;
  return {
    id: raw.recipeId,
    name: c.name,
    servings: Number.isInteger(size.value) ? size.value : 0,
    unitText: typeof size.unitText === "string" && size.unitText.trim() ? size.unitText : "portion",
    activeTime: seconds(c.prepTime),
    totalTime: seconds(c.totalTime),
    ingredients: strings(c.recipeIngredient?.length ? c.recipeIngredient : c.ingredients),
    steps: Array.isArray(steps) ? steps : [],
    hints: typeof c.hints === "string" ? (c.hints.trim() ? c.hints.trim().split(/\r?\n/) : []) : strings(c.hints),
    tools: (c.tool?.length ? c.tool : (c.tools ?? [])).map((t: unknown) => String(t).toUpperCase()),
  };
}

/** TM6 when a TM6 is among them (its steps also run on a TM7), else TM7, else TM5. */
const pickDevice = (devices: string[]) => (["TM6", "TM7", "TM5"] as Device[]).find((d) => devices.includes(d));

export class Cookidoo {
  readonly origin: string;
  private readonly settings: Settings;
  private readonly store: Store;
  private readonly fetcher: typeof fetch;
  private readonly delay: (seconds: number) => Promise<unknown>;
  private tokens: Tokens | null = null;
  private signingIn: Promise<Tokens> | null = null;
  private endpoints: Promise<Record<string, string>> | null = null;

  constructor(settings: Settings, store: Store, fetcher: typeof fetch = (...a) => fetch(...a), delay = sleep) {
    const host = (generated.sites as Record<string, string>)[`${settings.country} ${settings.language}`];
    if (!host)
      throw new ToolError(`No Cookidoo site for country '${settings.country}' and language '${settings.language}'`);
    if (settings.device && !DEVICES.includes(settings.device as Device))
      throw new ToolError(`Unknown COOKIDOO_DEVICE '${settings.device}'. Use one of: ${DEVICES.join(", ")}`);
    this.origin = `https://${host}`;
    this.settings = settings;
    this.store = store;
    this.fetcher = fetcher;
    this.delay = delay;
  }

  get language() {
    return this.settings.language;
  }
  get country() {
    return this.settings.country;
  }
  recipeUrl = (id: string) => `${this.origin}/recipes/recipe/${this.language}/${id}`;
  customRecipeUrl = (id: string) => `${this.origin}/created-recipes/${this.language}/${id}`;

  // --- Login -----------------------------------------------------------------------------------

  /** A key that changes with the account, so new credentials never use an old login. */
  private async key(kind: string): Promise<string> {
    const { email, password, country } = this.settings;
    return `cookidoo:${kind}:${base64url(await sha256(JSON.stringify([email, password, country]))).slice(0, 22)}`;
  }

  private async token(): Promise<string> {
    if (this.tokens && this.tokens.expires > Date.now()) return this.tokens.access;
    this.signingIn ??= this.storedOrNewTokens().finally(() => (this.signingIn = null));
    this.tokens = await this.signingIn;
    return this.tokens.access;
  }

  private async storedTokens(): Promise<Tokens | null> {
    const saved = await this.store.get(await this.key("tokens"));
    return saved ? JSON.parse(saved) : null;
  }

  private async storedOrNewTokens(): Promise<Tokens> {
    const saved = await this.storedTokens();
    if (saved && saved.expires > Date.now()) return saved;
    if (saved?.refresh) {
      try {
        return await this.requestTokens({ grant_type: "refresh_token", refresh_token: saved.refresh }, saved.refresh);
      } catch (error) {
        if (!(error instanceof AuthError)) throw error;
        // Refused: another request may have used this refresh token first and saved newer tokens
        const newer = await this.storedTokens();
        if (newer && newer.expires > Date.now()) return newer;
      }
    }
    const refused = await this.key("refused");
    const reason = await this.store.get(refused);
    if (reason) throw new AuthError(`${reason} (not tried again for a minute)`);
    try {
      return await this.newLogin();
    } catch (error) {
      // Don't repeat a refused login on every call: that could lock the account
      if (error instanceof AuthError) await this.store.put(refused, error.message, { expirationTtl: 60 });
      throw error;
    }
  }

  /** Log in again, whatever tokens are stored. */
  async login(): Promise<void> {
    this.tokens = await this.newLogin();
  }

  private async send(url: string | URL, init: RequestInit): Promise<Response> {
    try {
      return await this.fetcher(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
        ...init,
        headers: { ...(init.headers as Record<string, string>), "User-Agent": USER_AGENT },
      });
    } catch (error) {
      const host = new URL(url).host;
      const reason = (error as Error).name === "TimeoutError" ? "did not answer in time" : "could not be reached";
      throw new Error(`${host} ${reason}`);
    }
  }

  private async newLogin(): Promise<Tokens> {
    const { email, password, country, language } = this.settings;
    const cookies = new Cookies();
    const step = async (url: URL, init: RequestInit = {}) => {
      const response = await this.send(url, { ...init, headers: { ...init.headers, ...cookies.header(url) } });
      cookies.store(url, response);
      return response;
    };
    const locationOf = (response: Response) =>
      [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get("Location") : null;

    // 1. The login page: follow redirects, collecting cookies
    const verifier = random(48);
    const state = random(12);
    let url = new URL((await this.discovery()).authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      market: country,
      scope: "openid profile email offline offline_access",
      state,
      code_challenge: base64url(await sha256(verifier)),
      code_challenge_method: "S256",
      ui_locales: language,
    }).toString();
    let response = await step(url);
    for (let hops = 0, to = locationOf(response); to && hops < 10; hops++, to = locationOf(response)) {
      await response.body?.cancel();
      url = new URL(to, url);
      if (url.protocol !== "https:") throw new Error("Cookidoo's login page redirected to an unexpected address");
      response = await step(url);
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error(`Cookidoo's login page returned ${response.status}`);
    }
    const page = await response.text();
    const requestId =
      /<input[^>]*name=["']requestId["'][^>]*value=["']([^"']+)["']/.exec(page)?.[1] ??
      /<input[^>]*value=["']([0-9a-f-]{36})["'][^>]*name=["']requestId["']/.exec(page)?.[1];
    if (!requestId) throw new Error("Cookidoo's login page has changed: no login form found");

    // 2. The credentials, only ever sent to the login host. Redirects lead to the app's address
    url = new URL(`${CIAM}/login-srv/login`);
    response = await step(url, { method: "POST", body: new URLSearchParams({ requestId, username: email, password }) });
    let code: string | null = null;
    for (let hops = 0; hops < 10; hops++) {
      const to = locationOf(response);
      await response.body?.cancel();
      if (!to) break;
      if (to.startsWith(REDIRECT_URI)) {
        const answer = new URLSearchParams(to.split("?")[1] ?? "");
        if (answer.get("state") !== state) throw new Error("Cookidoo's login answered for another request");
        code = answer.get("code");
        break;
      }
      url = new URL(to, url);
      // The address itself is left out of the message: it can contain the email
      const reason = url.searchParams.get("error");
      if (reason === "invalid_username_password")
        throw new AuthError("Cookidoo rejected the email or password. Check COOKIDOO_EMAIL and COOKIDOO_PASSWORD");
      if (reason) throw new AuthError(`Cookidoo refused the login (${reason.slice(0, 60)})`);
      if (url.origin !== CIAM) throw new AuthError("Cookidoo's login redirected to another site");
      response = await step(url);
    }
    if (!code) throw new AuthError("Cookidoo did not accept the login. Check COOKIDOO_EMAIL and COOKIDOO_PASSWORD");

    // 3. Tokens
    return this.requestTokens({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    });
  }

  private async discovery(): Promise<{ authorization_endpoint: string; token_endpoint: string }> {
    const response = await this.send(`${CIAM}/.well-known/openid-configuration`, {});
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Cookidoo's login service returned ${response.status}`);
    }
    return response.json();
  }

  private async requestTokens(form: Record<string, string>, oldRefresh: string | null = null): Promise<Tokens> {
    const { token_endpoint } = await this.discovery();
    const response = await this.send(token_endpoint, {
      method: "POST",
      body: new URLSearchParams({ ...form, client_id: CLIENT_ID }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      const message = `Cookidoo's login service refused the request (${response.status})`;
      throw response.status < 500 && response.status !== 429 ? new AuthError(message) : new Error(message);
    }
    const answer = (await response.json()) as Json;
    if (typeof answer.access_token !== "string") throw new Error("Cookidoo's login service sent no token");
    const tokens: Tokens = {
      access: answer.access_token,
      refresh: answer.refresh_token ?? oldRefresh,
      expires: Date.now() + (Number(answer.expires_in ?? 43200) - 300) * 1000,
    };
    await this.store.put(await this.key("tokens"), JSON.stringify(tokens));
    return tokens;
  }

  // --- Requests --------------------------------------------------------------------------------

  /** Path templates from Cookidoo's discovery documents, kept for a day. */
  private async paths(): Promise<Record<string, string>> {
    const key = `cookidoo:paths:${new URL(this.origin).host}`;
    const saved = JSON.parse((await this.store.get(key)) ?? "{}");
    if (Object.keys(RELATIONS).every((relation) => saved[relation])) return saved;
    const services = [...new Set(Object.values(RELATIONS).map(([service]) => service))];
    const links = Object.fromEntries(
      await Promise.all(
        services.map(async (service) => {
          const response = await this.send(`${this.origin}/${service}/.well-known/home`, {
            headers: { Accept: "application/json" },
          });
          if (!response.ok) {
            await response.body?.cancel();
            throw new HttpError(`Finding the address of "${service}"`, response.status);
          }
          return [service, ((await response.json()) as Json)._links ?? {}] as const;
        }),
      ),
    );
    const paths: Record<string, string> = {};
    for (const [relation, [service]] of Object.entries(RELATIONS)) {
      const link = [links[service][relation]].flat()[0];
      if (typeof link?.href !== "string") throw new Error(`Cookidoo no longer lists the address of "${relation}"`);
      paths[relation] = pathTemplate(relation, link.href);
    }
    await this.store.put(key, JSON.stringify(paths), { expirationTtl: 86400 });
    return paths;
  }

  private async authorized(url: string, init: RequestInit): Promise<Response> {
    const attempt = async () =>
      this.send(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${await this.token()}` } });
    const response = await attempt();
    if (response.status !== 401) return response;
    await response.body?.cancel();
    await this.login();
    return attempt();
  }

  private async request(relation: string, operation: string, options: Request = {}): Promise<any> {
    this.endpoints ??= this.paths();
    const template = (await this.endpoints.catch((error) => ((this.endpoints = null), Promise.reject(error))))[relation];
    const values: Record<string, string> = {
      language: this.language,
      locale: this.language.split("-")[0],
      ...options.path,
    };
    const url = new URL(this.origin + template.replace(/\{(\w+)\}/g, (_, name) => encodeURIComponent(values[name])));
    for (const [name, value] of options.query ?? []) url.searchParams.append(name, value);
    const headers: Record<string, string> = { Accept: options.accept ?? "application/json" };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const response = await this.authorized(url.href, { method: options.method ?? "GET", headers, body });
    if (response.status !== 200 && response.status !== 201 && response.status !== 204) {
      await response.body?.cancel();
      throw new HttpError(operation, response.status);
    }
    const answer = await response.text();
    try {
      return answer ? JSON.parse(answer) : null;
    } catch {
      return null; // some writes answer with plain text
    }
  }

  /** A page of the Cookidoo website, as the logged-in user. */
  private async page(path: string): Promise<string> {
    const response = await this.authorized(this.origin + path, { headers: { Accept: "text/html" } });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new HttpError("Reading a Cookidoo page", response.status);
    }
    const html = await response.text();
    if (html.length > MAX_HTML) throw new Error("the Cookidoo page is too large");
    return html;
  }

  // --- Catalogue recipes -----------------------------------------------------------------------

  /** `maxTotalTime` is in minutes. Cookidoo wants one `ingredients` parameter per ingredient. */
  async search(query: string, ingredients: string[], maxTotalTime: number | null, limit: number) {
    const parameters: [string, string][] = [["languages", this.language.split("-")[0]]];
    if (query) parameters.push(["query", query]);
    for (const ingredient of ingredients) parameters.push(["ingredients", ingredient]);
    if (maxTotalTime) parameters.push(["totalTime", String(maxTotalTime * 60)]);
    parameters.push(["limit", String(limit)]);
    const result = await this.request("search:home", "Search", { query: parameters });
    const hits: Json[] = result?.data ?? result?.recipes ?? [];
    return hits
      .filter((hit) => typeof hit?.id === "string")
      .map((hit) => ({ id: hit.id as string, name: String(hit.title ?? hit.name ?? "") }));
  }

  recipe = (id: string): Promise<Json> => this.request("recipe:details", "Loading the recipe", { path: { id } });

  async servingVariants(id: string): Promise<Map<number, string>> {
    if (!/^r[A-Za-z0-9]{1,30}$/.test(id)) throw new Error("unexpected recipe ID");
    return parseServingVariants(await this.page(`/recipes/recipe/${this.language}/${id}`), id);
  }

  async scalableServings(id: string): Promise<number[]> {
    if (!/^r[A-Za-z0-9]{1,30}$/.test(id)) throw new Error("unexpected recipe ID");
    return parseScalableServings(
      await this.page(`/created-recipes/${this.language}/import/preview?cookidooRecipeId=${id}`),
    );
  }

  // --- Custom recipes --------------------------------------------------------------------------

  async customRecipes(): Promise<CustomRecipe[]> {
    const relation = "customer-recipes:recipe-create";
    const result = await this.request(relation, "Listing custom recipes", { accept: CUSTOM_RECIPE });
    if (!Array.isArray(result?.items)) throw new Error("Cookidoo sent an unexpected list of custom recipes");
    return result.items.map(customRecipeOf);
  }

  async customRecipe(id: string): Promise<CustomRecipe> {
    const options = { path: { id }, accept: CUSTOM_RECIPE };
    return customRecipeOf(await this.request("customer-recipes:recipe-details", "Loading the custom recipe", options));
  }

  private async patch(id: string, parts: Json[]): Promise<void> {
    // Cookidoo answers 400 for a second or two after a recipe is created or copied. Once one
    // part was accepted, a 400 is about the content.
    let delays = [1, 2, 4];
    for (const body of parts) {
      for (;;) {
        try {
          const operation = `Saving the recipe's ${Object.keys(body)[0]}`;
          await this.request("customer-recipes:recipe-details", operation, { method: "PATCH", path: { id }, body });
          break;
        } catch (error) {
          const wait = error instanceof HttpError && error.status === 400 ? delays.shift() : undefined;
          if (wait === undefined) throw error;
          await this.delay(wait);
        }
      }
      delays = [];
    }
  }

  async createRecipe(recipe: Recipe, device: Device): Promise<CustomRecipe> {
    const parts = patchParts(recipe, this.language, "portion"); // may refuse a step: before creating anything
    const created = await this.request("customer-recipes:recipe-create", "Creating the recipe", {
      method: "POST",
      body: { recipeName: recipe.name },
    });
    const id = created?.recipeId;
    if (typeof id !== "string" || !id) throw new Error("Cookidoo created the recipe but sent no ID");
    try {
      const metadata = [{ workStatus: "PRIVATE" }, { recipeMetadata: { requiresAnnotationsCheck: false } }];
      await this.patch(id, [{ tools: [device] }, ...parts.slice(1), ...metadata]); // the name is already set
      return await this.customRecipe(id);
    } catch (error) {
      throw new Error(
        `${(error as Error).message}. The recipe exists but is incomplete (ID: ${id}): save it again with ` +
          "update_custom_recipe instead of creating another one",
      );
    }
  }

  async updateRecipe(id: string, recipe: Recipe): Promise<CustomRecipe> {
    const { unitText } = await this.customRecipe(id);
    await this.patch(id, patchParts(recipe, this.language, unitText));
    return this.customRecipe(id);
  }

  async copyRecipe(id: string, servings: number | null): Promise<CustomRecipe> {
    const servingSize = servings ?? ((await this.recipe(id)).servingSize?.quantity?.value || 0);
    const body = { recipeUrl: this.recipeUrl(id), servingSize };
    return customRecipeOf(
      await this.request("customer-recipes:recipe-create", "Copying the recipe", { method: "POST", body }),
    );
  }

  deleteRecipe = (id: string) =>
    this.request("customer-recipes:recipe-details", "Deleting the recipe", { method: "DELETE", path: { id } });

  // --- Account and devices ---------------------------------------------------------------------

  profile = (): Promise<Json> => this.request("community-profile:user-private-profile", "Loading the account");
  subscription = async (): Promise<Json | undefined> =>
    ((await this.request("ownership:subscriptions", "Loading the subscription")) ?? []).find((s: Json) => s.active);
  devices = async (): Promise<string[]> =>
    ((await this.request("customer-devices:thermomix-versions", "Loading the devices")) ?? []).map(String);

  /** The device whose rules apply, and where that choice came from. */
  async resolveDevice(explicit: Device | null, recipeId?: string): Promise<[Device, string]> {
    if (explicit) return [explicit, "given"];
    if (recipeId) {
      const recipe = await this.customRecipe(recipeId).catch(() => null);
      const device = recipe && pickDevice(recipe.tools);
      if (device) return [device, "the recipe's devices"];
    }
    if (this.settings.device) return [this.settings.device as Device, "COOKIDOO_DEVICE"];
    try {
      const device = pickDevice(await this.devices());
      if (device) return [device, "the devices linked to the account"];
    } catch {
      return [DEFAULT_DEVICE, "default (linked devices could not be read)"];
    }
    return [DEFAULT_DEVICE, "default"];
  }

  /** The modes the recipe editor offers, kept for an hour. Falls back to the built-in list. */
  async catalog(recipeId?: string): Promise<Catalog> {
    const key = `cookidoo:modes:${this.country}:${this.language}`;
    const saved = await this.store.get(key);
    if (saved) return JSON.parse(saved);
    let catalog: Catalog;
    let ttl = 3600;
    try {
      const id = recipeId ?? (await this.customRecipes())[0]?.id;
      if (!id) return { ...BUILTIN_CATALOG, note: "built-in list: no own recipe yet to read the editor from" };
      catalog = parseEditorHtml(
        await this.page(`/created-recipes/${this.language}/${id}/edit/ingredients-and-preparation-steps`),
      );
    } catch (error) {
      const note = `built-in list: the Cookidoo editor could not be read (${(error as Error).message})`;
      catalog = { ...BUILTIN_CATALOG, note };
      ttl = 300;
    }
    await this.store.put(key, JSON.stringify(catalog), { expirationTtl: ttl });
    return catalog;
  }

  // --- Shopping list ---------------------------------------------------------------------------

  async shoppingList() {
    const list = await this.request("pantry:home", "Loading the shopping list");
    const recipes: Json[] = [...list.recipes, ...list.customerRecipes];
    return {
      recipes: recipes.map((r) => ({ id: r.id as string, name: r.title as string })),
      ingredients: recipes.flatMap((r) => r.recipeIngredientGroups.map(itemOf)) as Item[],
      additional: list.additionalItems.map(itemOf) as Item[],
    };
  }

  async addToShoppingList(ids: string[], customIds: string[]): Promise<number> {
    let items = 0;
    for (const recipeIDs of [ids, customIds.map((id) => ({ id, source: "CUSTOMER" }))]) {
      if (!recipeIDs.length) continue;
      const operation = "Adding recipes to the shopping list";
      const result = await this.request("pantry:recipe-ingredients", operation, { method: "POST", body: { recipeIDs } });
      for (const recipe of result?.data ?? []) items += recipe.recipeIngredientGroups.length;
    }
    return items;
  }

  async removeFromShoppingList(ids: string[], customIds: string[]): Promise<void> {
    for (const recipeIDs of [ids, customIds])
      if (recipeIDs.length)
        await this.request("pantry:remove-recipe", "Removing recipes from the shopping list", {
          method: "POST",
          body: { recipeIDs },
        });
  }

  private async itemRequest(relation: string, operation: string, body: Json): Promise<Item[]> {
    const result = await this.request(relation, operation, { method: "POST", body });
    return (result?.data ?? []).map(itemOf);
  }
  addItems = (itemsValue: string[]) =>
    this.itemRequest("pantry:add-additional-items-v2", "Adding items", { itemsValue });
  renameItems = (additionalItems: { id: string; name: string }[]) =>
    this.itemRequest("pantry:edit-additional-items", "Renaming items", { additionalItems });
  removeItems = (additionalItemIDs: string[]) =>
    this.itemRequest("pantry:remove-additional-items", "Removing items", { additionalItemIDs });

  async markItems(ingredientIds: string[], additionalIds: string[], isOwned: boolean): Promise<void> {
    const ownedTimestamp = Math.floor(Date.now() / 1000);
    const marked = (ids: string[]) => ids.map((id) => ({ id, isOwned, ownedTimestamp }));
    if (ingredientIds.length)
      await this.itemRequest("pantry:edit-ingredients-ownership", "Ticking items", { ingredients: marked(ingredientIds) });
    if (additionalIds.length)
      await this.itemRequest("pantry:edit-additional-items-ownership", "Ticking items", {
        additionalItems: marked(additionalIds),
      });
  }

  clearShoppingList = () => this.request("pantry:home", "Clearing the shopping list", { method: "DELETE" });

  // --- Meal plan -------------------------------------------------------------------------------

  /** The planned days of the 7 days from `day` (Cookidoo leaves empty days out). */
  async week(day: string): Promise<PlannedDay[]> {
    const result = await this.request("planning:api-my-week-from-date", "Loading the meal plan", { path: { day } });
    return result.myDays.map(dayOf);
  }

  async plan(day: string, recipeIds: string[], custom: boolean): Promise<void> {
    const body = { recipeIds, dayKey: day, ...(custom ? { recipeSource: "CUSTOMER" } : {}) };
    await this.request("planning:api-my-day", "Adding to the meal plan", { method: "PUT", body });
  }

  async unplan(day: string, recipe: string, custom: boolean): Promise<void> {
    await this.request("planning:api-my-day-recipes", "Removing from the meal plan", {
      method: "DELETE",
      path: { day, recipe },
      query: custom ? [["recipeSource", "CUSTOMER"]] : [],
    });
  }

  // --- Collections -----------------------------------------------------------------------------

  async collections(managed: boolean, page: number) {
    const [relation, accept, field] = managed
      ? (["organize:api-managed-list", MANAGED_LIST, "managedlists"] as const)
      : (["organize:api-custom-list", CUSTOM_LIST, "customlists"] as const);
    const result = await this.request(relation, "Loading collections", { query: [["page", String(page)]], accept });
    return {
      collections: result[field].map(collectionOf) as Collection[],
      count: result.page.totalElements as number,
      pages: result.page.totalPages as number,
    };
  }

  private async collectionRequest(relation: string, operation: string, options: Request): Promise<Collection> {
    return collectionOf((await this.request(relation, operation, options)).content);
  }
  follow = (collectionId: string) =>
    this.collectionRequest("organize:api-managed-list", "Following the collection", {
      method: "POST",
      body: { collectionId },
      accept: MANAGED_LIST,
    });
  unfollow = (id: string) =>
    this.request("organize:api-managed-list-single", "Unfollowing the collection", {
      method: "DELETE",
      path: { id },
      accept: MANAGED_LIST,
    });
  createCollection = (title: string) =>
    this.collectionRequest("organize:api-custom-list", "Creating the collection", {
      method: "POST",
      body: { title },
      accept: CUSTOM_LIST,
    });
  deleteCollection = (id: string) =>
    this.request("organize:api-custom-list-modify", "Deleting the collection", {
      method: "DELETE",
      path: { id },
      accept: CUSTOM_LIST,
    });
  addToCollection = (id: string, recipeIds: string[]) =>
    this.collectionRequest("organize:api-custom-list-modify", "Adding to the collection", {
      method: "PUT",
      path: { id },
      body: { recipeIds },
    });
  removeFromCollection = (id: string, recipe: string) =>
    this.request("organize:api-custom-list-recipe", "Removing from the collection", {
      method: "DELETE",
      path: { id, recipe },
    });
}
