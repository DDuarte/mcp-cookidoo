/**
 * The MCP tools. Names, descriptions and input schemas come from the Python server
 * (generated.json); this file holds what each tool does. The answers are worded the same.
 */
import { Validator } from "@cfworker/json-schema";
import { z } from "zod";
import { amountOf, HttpError, ToolError, type Collection, type Cookidoo, type CustomRecipe, type Item } from "./cookidoo.ts";
import generated from "./generated.json" with { type: "json" };
import {
  availableModes, checkSteps, describeTime, MODE_RULES, modeDevices, MODES, readStep, RecipeSchema, toCookidooStep,
  type Device, type Json, type Recipe,
} from "./recipes.ts";

const MAX_IDS = 50;
const MAX_NAME_LENGTH = 200;

// --- Helpers ---------------------------------------------------------------------------------

/** Names from Cookidoo are untrusted: one line each, so that they can't imitate tool output. */
export const oneLine = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();

const entities = generated.entities as Record<string, string>;
export const stripMarkup = (value: string) =>
  oneLine(
    value.replace(/<[^>]+>/g, "").replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|\w+);/gi, (whole, name: string) => {
      if (name[0] !== "#") return entities[name] ?? (name === "apos" ? "'" : whole);
      const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }),
  );

const minutes = (seconds: unknown) => (seconds ? `${Math.round(Number(seconds) / 60)} min` : "?");

function validId(value: string, what = "recipe ID"): string {
  const id = value.trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id))
    throw new ToolError(`Invalid ${what}: expected 1-64 letters, digits, '-' or '_' (e.g. 'r59322').`);
  return id;
}

function validIds(values: string[], what = "recipe ID", none = "Provide at least one recipe ID."): string[] {
  const ids = [...new Set(values.map((v) => validId(v, what)))];
  if (!ids.length) throw new ToolError(none);
  return ids;
}

function recipeIds(args: Json): { official: string[]; custom: string[] } {
  const official = [...new Set<string>((args.recipe_ids ?? []).map((v: string) => validId(v)))];
  const custom = [...new Set<string>((args.custom_recipe_ids ?? []).map((v: string) => validId(v, "custom recipe ID")))];
  if (!official.length && !custom.length)
    throw new ToolError("Provide at least one ID in recipe_ids or custom_recipe_ids.");
  if (official.length + custom.length > MAX_IDS) throw new ToolError(`Too many recipes: at most ${MAX_IDS} per call.`);
  return { official, custom };
}

function requireConfirm(confirm: unknown, what: string) {
  if (confirm !== true)
    throw new ToolError(
      `Not done: this would ${what}, which cannot be undone. Ask the user to confirm, then call again with confirm=true.`,
    );
}

/** A list, or a string with one item per line (commas are kept). */
const lines = (value: string[] | string, numbered = false) =>
  (typeof value === "string" ? value.split("\n") : value)
    // Only a marker followed by a space: "1.5 l Wasser", "2-3 Minuten", "-20 °C" are text
    .map((line) => (numbered ? line.replace(/^\s*(\d+[.)]|[-•*])\s+/, "") : line).trim())
    .filter(Boolean);

function parseRecipe(value: unknown): Recipe {
  const result = RecipeSchema.safeParse(value);
  if (!result.success) throw new ToolError(`Invalid recipe data:\n${z.prettifyError(result.error)}`);
  return result.data;
}

function parseRecipeJson(json: string): Recipe {
  let value: unknown;
  try {
    // Tolerate text a client may have kept before the JSON ("URL: ..." of get_custom_recipe)
    value = JSON.parse(json.slice(Math.max(0, json.indexOf("{"))));
  } catch (error) {
    throw new ToolError(`Invalid recipe data: not valid JSON (${(error as Error).message})`);
  }
  return parseRecipe(value);
}

/** Check the recipe's settings for the device; an error lists every problem. */
async function checkDevice(api: Cookidoo, recipe: Recipe, device: Device | null, recipeId?: string) {
  const [resolved, source] = await api.resolveDevice(device, recipeId);
  const catalog = await api.catalog(recipeId);
  const { errors, warnings } = checkSteps(recipe.steps, resolved, catalog);
  recipe.steps.forEach((step, i) => {
    try {
      toCookidooStep(step, api.language);
    } catch (error) {
      errors.push(`Step ${i + 1}: ${(error as Error).message}`);
    }
  });
  if (errors.length)
    throw new ToolError(
      `Not valid for the ${resolved} (device: ${source}):\n${errors.map((e) => `- ${e}`).join("\n")}\n` +
        'Fix these settings, or pass device="TM6"/"TM7" if the recipe is for another Thermomix. ' +
        "get_thermomix_modes lists what each device supports.",
    );
  const notes = [
    `Checked for the ${resolved} (device: ${source}; modes: ${catalog.note}).`,
    ...warnings.map((w) => `Warning: ${w}`),
  ];
  return { device: resolved, notes };
}

const savedRecipe = (api: Cookidoo, saved: CustomRecipe, recipe: Recipe, notes: string[]) =>
  [
    `Recipe ID: ${saved.id}`,
    `URL: ${api.customRecipeUrl(saved.id)}`,
    ...notes,
    "Steps as shown on Cookidoo:",
    ...recipe.steps.map((step, i) => `  ${i + 1}. ${oneLine(toCookidooStep(step, api.language).text)}`),
  ].join("\n");

/** A custom recipe in the format of update_custom_recipe, and the steps that lose settings. */
export function editableRecipe(recipe: CustomRecipe): { data: Recipe; lostIn: number[] } {
  const steps: Recipe["steps"] = [];
  const lostIn: number[] = [];
  for (const raw of recipe.steps) {
    const { step, lost } = readStep(raw);
    if (lost) lostIn.push(steps.length + 1);
    if (step) steps.push(step);
  }
  const whole = (seconds: number) => Math.min(Math.max(1, Math.round(seconds / 60)), 30 * 24 * 60);
  const total = whole(recipe.totalTime);
  const data = {
    name: recipe.name,
    ingredients: recipe.ingredients,
    steps,
    servings: recipe.servings,
    prep_time: Math.min(whole(recipe.activeTime), total),
    total_time: total,
    hints: recipe.hints.length ? recipe.hints : null,
  };
  return { data, lostIn };
}

/** Each recipe, or its Vorwerk version for that many servings. Throws if one has none. */
async function forServings(api: Cookidoo, ids: string[], servings: number | null) {
  if (servings === null || !ids.length) return { ids, notes: [] as string[] };
  const chosen: string[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const variants = await api.servingVariants(id);
    let sizes = [...variants.keys()].sort((a, b) => a - b);
    if (!variants.size) sizes = [(await api.recipe(id)).servingSize?.quantity?.value ?? 0];
    if (sizes.includes(servings)) {
      chosen.push(variants.get(servings) ?? id);
      continue;
    }
    const scaled = await api.scalableServings(id).catch((): number[] => []);
    missing.push(
      `  - ${id}: Vorwerk recipe for ${sizes.join(", ")} servings` +
        (scaled.length ? `; scaled copy possible for ${scaled.join(", ")}` : ""),
    );
  }
  if (missing.length)
    throw new ToolError(
      `No Vorwerk version for ${servings} servings, so nothing was added:\n${missing.join("\n")}\n` +
        "Use one of these sizes, or leave out servings for the recipe's own size. Another size is only possible as a " +
        "scaled copy among the user's own recipes (copy_recipe_to_custom with servings, then add the copy with " +
        "custom_recipe_ids). Tell the user before doing that: a scaled copy is a custom recipe, it has no Vorwerk " +
        "success guarantee, Cookidoo may not scale every step, and it looks different while cooking than a Vorwerk recipe.",
    );
  const notes = ids.flatMap((id, i) =>
    chosen[i] === id ? [] : [`\n  ${id} → ${chosen[i]} (the ${servings}-serving version)`],
  );
  return { ids: chosen, notes };
}

const general = (value: number) => String(Number(value.toPrecision(6)));

/** One line per ingredient across recipes; amounts with the same unit are added up. */
export function consolidate(ingredients: Item[], additional: Item[]): string[] {
  interface Group {
    name: string;
    sums: Map<string, [number, number]>;
    other: string[];
    count: number;
  }
  const groups = new Map<string, Group>();
  for (const item of ingredients) {
    if (item.owned) continue;
    const name = oneLine(item.name);
    const group: Group = groups.get(name.toLowerCase()) ?? { name, sums: new Map(), other: [], count: 0 };
    groups.set(name.toLowerCase(), group);
    group.count++;
    const amount = oneLine(item.amount);
    const match = /^(\d+(?:[.,]\d+)?)(?:\s*-\s*(\d+(?:[.,]\d+)?))?\s*(.*)$/.exec(amount);
    if (!match) {
      group.other.push(amount || "no amount");
      continue;
    }
    const low = Number(match[1].replace(",", "."));
    const high = match[2] ? Number(match[2].replace(",", ".")) : low;
    const total = group.sums.get(match[3].trim()) ?? [0, 0];
    group.sums.set(match[3].trim(), [total[0] + low, total[1] + high]);
  }
  const result = [...groups.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name, sums, other, count }) => {
      const parts = [...sums].map(([unit, [low, high]]) =>
        `${low === high ? general(low) : `${general(low)} - ${general(high)}`} ${unit}`.trim(),
      );
      return `  - ${name}: ${[...parts, ...other].join(" + ")}${count > 1 ? ` (in ${count} recipes)` : ""}`;
    });
  return [...result, ...additional.filter((i) => !i.owned).map((i) => `  - ${oneLine(i.name)} (added by hand)`)];
}

function describeCollection(c: Collection): string[] {
  const count = c.chapters.reduce((sum, chapter) => sum + chapter.recipes.length, 0);
  const result = [`- ${oneLine(c.name)} | ID: ${c.id} | ${count} recipe(s)`];
  if (c.description) result.push(`  Description: ${oneLine(c.description)}`);
  for (const chapter of c.chapters) {
    if (c.chapters.length > 1 && chapter.name) result.push(`  ${oneLine(chapter.name)}:`);
    result.push(...chapter.recipes.map((r) => `    - ${oneLine(r.name)} | ID: ${r.id}`));
  }
  return result;
}

const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

const MODE_EXAMPLES: Record<string, string> = {
  dough: '{"mode": "dough", "time": 120}',
  browning: '{"mode": "browning", "time": 600, "temperature": "160", "power": "gentle"}',
  steaming: '{"mode": "steaming", "time": 1200, "speed": "1", "accessory": "varoma"}',
  turbo: '{"mode": "turbo", "time": 1}',
  rice_cooker: '{"mode": "rice_cooker"}',
  warm_up: '{"mode": "warm_up", "temperature": "65", "speed": "soft"}',
  blend: '{"mode": "blend", "time": 60, "speed": "8"}',
};
function modeLimits(mode: string, device: Device): string {
  const { time, speeds, temperatures } = MODE_RULES[mode];
  const parts: string[] = [];
  if (mode === "turbo")
    parts.push("time 0.5, 1 or 2 s", device === "TM7" ? "pulses 1 to 9" : "1 pulse (pulses: TM7 only)");
  else if (time) parts.push(`time ${describeTime(time[0])} to ${describeTime(time[1])}`);
  if (mode === "browning") parts.push("temperature 140 to 160 °C, power gentle or intense");
  if (mode === "steaming")
    parts.push('speed soft to 5, reverse, accessory "varoma", "simmering_basket" or "varoma_and_simmering_basket"');
  if (speeds) parts.push(`speed ${speeds.join(", ")}`);
  if (temperatures) parts.push(`temperature ${temperatures[0]} to ${temperatures.at(-1)} °C, no time`);
  return parts.join("; ") || "no settings";
}

// --- Tools -----------------------------------------------------------------------------------

type Tool = (api: Cookidoo, args: any, today: string) => Promise<string | string[]>;

export const TOOLS: Record<string, Tool> = {
  async connect_to_cookidoo(api) {
    await api.login();
    return `Connected to ${api.origin}.`;
  },

  async get_account_info(api) {
    const [profile, subscription, devices] = await Promise.all([api.profile(), api.subscription(), api.devices()]);
    const [device, source] = await api.resolveDevice(null);
    return [
      `User: ${oneLine(profile.userInfo?.username)}`,
      `Site: ${api.origin} (${api.country}, ${api.language})`,
      ...(subscription
        ? [
            `Subscription: ${oneLine(subscription.subscriptionLevel)} (${oneLine(subscription.status)}, active)`,
            `Subscription expires: ${oneLine(subscription.expires) || "?"}`,
          ]
        : ["Subscription: none active"]),
      `Devices: ${devices.map(oneLine).join(", ") || "none linked"}`,
      `Device for new recipes: ${device} (${source})`,
    ].join("\n");
  },

  async list_devices(api) {
    const devices = await api.devices();
    return devices.map((d) => `- ${oneLine(d)}`).join("\n") || "No Thermomix linked to this account.";
  },

  async get_thermomix_modes(api, { device }) {
    const [resolved, source] = await api.resolveDevice(device);
    const catalog = await api.catalog();
    const available = availableModes(catalog, resolved);
    const unavailable = MODES.filter((m) => !available.includes(m));
    const result = [
      `Thermomix ${resolved} (device: ${source}; modes: ${catalog.note})`,
      "",
      `Manual settings (no mode): time 1 s to 99 min; temperature 37 to 120 °C${resolved === "TM6" ? ', or "varoma" (TM6 only)' : ""}, ` +
        "or none; speed soft or 0.5 to 10, at most 6 with a temperature; reverse.",
      '  Example: {"time": 180, "temperature": "120", "speed": "1", "reverse": true}',
    ];
    if (available.length) result.push("", `Modes on the ${resolved}:`);
    for (const mode of available)
      result.push(`- ${mode}: ${modeLimits(mode, resolved)}`, `  Example: ${MODE_EXAMPLES[mode]}`);
    if (unavailable.length) result.push("", `Not available on the ${resolved}:`);
    for (const mode of unavailable) {
      const devices = modeDevices(catalog, mode);
      result.push(`- ${mode} (${devices.length ? `only on the ${devices.join("/")}` : "not offered by Cookidoo"})`);
    }
    return result.join("\n");
  },

  async search_recipes(api, { query, ingredients, max_total_time, max_results }) {
    if (!query && !ingredients) throw new ToolError("Provide a query and/or a list of ingredients.");
    const wanted = ingredients.split(ingredients.includes("\n") ? "\n" : ",").map((i: string) => i.trim());
    const hits = await api.search(query, wanted.filter(Boolean), max_total_time, max_results);
    if (!hits.length) return "No recipes found. Try fewer or more common ingredients.";
    return [
      `Found ${hits.length} recipes:`,
      "",
      ...hits.map((hit, i) => `${i + 1}. ${oneLine(hit.name)}\n   ID: ${hit.id} | ${api.recipeUrl(hit.id)}`),
    ].join("\n");
  },

  async get_recipe_details(api, args) {
    const id = validId(args.recipe_id);
    const recipe = await api.recipe(id);
    // A convenience: the recipe itself is what was asked for
    const variants = await api.servingVariants(id).catch(() => new Map<number, string>());
    const others = [...variants].filter(([, other]) => other !== id).sort((a, b) => a[0] - b[0]);
    const timeOf = (type: string) => minutes(recipe.times?.find((t: Json) => t.type === type)?.quantity?.value);
    const result = [
      `Name: ${oneLine(recipe.title)}`,
      `ID: ${id}`,
      `Servings: ${recipe.servingSize?.quantity?.value ?? "?"}`,
    ];
    if (others.length)
      result.push(
        `Also as a Vorwerk recipe for: ${others.map(([n, other]) => `${n} servings (${other})`).join(", ")} ` +
          "(pass servings to add_recipes_to_shopping_list or add_to_meal_plan)",
      );
    result.push(
      `Active time: ${timeOf("activeTime")}`,
      `Total time: ${timeOf("totalTime")}`,
      `Difficulty: ${oneLine(recipe.difficulty)}`,
    );
    if (recipe.recipeUtensils?.length)
      result.push(`Utensils: ${recipe.recipeUtensils.map((u: Json) => oneLine(u.utensilNotation)).join(", ")}`);
    result.push("", "Ingredients:");
    for (const group of recipe.recipeIngredientGroups ?? [])
      for (const i of group.recipeIngredients) {
        const line = [amountOf(i), i.ingredientNotation].map(oneLine).filter(Boolean).join(" ");
        result.push(`  - ${line}${i.preparation ? `, ${oneLine(i.preparation)}` : ""}`);
      }
    let number = 0;
    for (const group of recipe.recipeStepGroups ?? []) {
      result.push("", group.title ? `${oneLine(group.title)}:` : "Steps:");
      for (const step of group.recipeSteps) result.push(`${++number}. ${stripMarkup(step.formattedText ?? "")}`);
    }
    if (recipe.additionalInformation?.length)
      result.push("", "Notes:", ...recipe.additionalInformation.map((n: Json) => `  - ${stripMarkup(n.content ?? "")}`));
    return [...result, "", `URL: ${api.recipeUrl(id)}`].join("\n");
  },

  async list_custom_recipes(api) {
    const recipes = await api.customRecipes();
    return (
      recipes
        .map(
          (r) =>
            `- ${oneLine(r.name)} (${r.servings} servings, ${minutes(r.totalTime)})\n  ID: ${r.id} | ${api.customRecipeUrl(r.id)}`,
        )
        .join("\n") || "No custom recipes on this account yet."
    );
  },

  async get_custom_recipe(api, args) {
    const recipe = await api.customRecipe(validId(args.recipe_id));
    const { data, lostIn } = editableRecipe(recipe);
    const warning = lostIn.length
      ? `Warning: step(s) ${lostIn.join(", ")} have machine settings this server cannot represent (e.g. a mode it does ` +
        "not know). They are missing below, and update_custom_recipe would remove them from Cookidoo (the step text " +
        "stays). Tell the user before updating, or let them edit this recipe in the Cookidoo app.\n\n"
      : "";
    return `${warning}URL: ${api.customRecipeUrl(recipe.id)}\n\n${JSON.stringify(data, null, 2)}`;
  },

  async generate_recipe_structure(api, args) {
    const steps =
      typeof args.steps === "string"
        ? lines(args.steps, true)
        : args.steps.flatMap((step: unknown) => (typeof step === "string" ? lines([step], true) : [step]));
    const { name, servings, prep_time, total_time } = args;
    const hints = lines(args.hints);
    const recipe = parseRecipe({
      name,
      ingredients: lines(args.ingredients),
      steps,
      servings,
      prep_time,
      total_time,
      hints: hints.length ? hints : null,
    });
    const { notes } = await checkDevice(api, recipe, args.device);
    // The JSON is the first block, on its own, so that it can be passed on as it is
    return [JSON.stringify(recipe, null, 2), notes.join("\n")];
  },

  async upload_custom_recipe(api, args) {
    const recipe = parseRecipeJson(args.recipe_json);
    const { device, notes } = await checkDevice(api, recipe, args.device);
    const created = await api.createRecipe(recipe, device);
    return `Recipe '${oneLine(created.name)}' created for the ${device}.\n${savedRecipe(api, created, recipe, notes)}`;
  },

  async update_custom_recipe(api, args) {
    const id = validId(args.recipe_id);
    const recipe = parseRecipeJson(args.recipe_json);
    const { notes } = await checkDevice(api, recipe, args.device, id);
    const updated = await api.updateRecipe(id, recipe);
    return `Recipe '${oneLine(updated.name)}' updated.\n${savedRecipe(api, updated, recipe, notes)}`;
  },

  async delete_custom_recipe(api, args) {
    const id = validId(args.recipe_id);
    requireConfirm(args.confirm, `permanently delete the custom recipe ${id}`);
    await api.deleteRecipe(id);
    return `Custom recipe ${id} deleted.`;
  },

  async copy_recipe_to_custom(api, args) {
    const id = validId(args.recipe_id);
    try {
      const copy = await api.copyRecipe(id, args.servings);
      return (
        `Recipe copied as '${oneLine(copy.name)}' (${copy.servings} servings).\n` +
        `Custom recipe ID: ${copy.id}\nURL: ${api.customRecipeUrl(copy.id)}`
      );
    } catch (error) {
      const sizes = args.servings === null ? [] : await api.scalableServings(id).catch((): number[] => []);
      if (sizes.length && !sizes.includes(args.servings))
        throw new ToolError(`Cookidoo can't scale ${id} to ${args.servings} servings. Sizes it offers: ${sizes.join(", ")}.`);
      throw error;
    }
  },

  async get_shopping_list(api, { consolidated }) {
    const { recipes, ingredients, additional } = await api.shoppingList();
    if (!recipes.length && !ingredients.length && !additional.length) return "The shopping list is empty.";
    if (consolidated) {
      const toBuy = consolidate(ingredients, additional);
      if (!toBuy.length) return "Everything on the shopping list is ticked off.";
      const header = `To buy, from ${recipes.length} recipe(s) and items added by hand (${toBuy.length} lines):`;
      return [header, ...toBuy].join("\n");
    }
    const show = (i: Item) =>
      `  ${i.owned ? "[x]" : "[ ]"} ${[i.amount, i.name].map(oneLine).filter(Boolean).join(" ")} | ID: ${i.id}`;
    const orNone = (list: string[]) => (list.length ? list : ["  (none)"]);
    return [
      `Recipes (${recipes.length}):`,
      ...orNone(recipes.map((r) => `  - ${oneLine(r.name)} | ID: ${r.id}`)),
      "",
      `Ingredients (${ingredients.length}):`,
      ...orNone(ingredients.map(show)),
      "",
      `Other items (${additional.length}):`,
      ...orNone(additional.map(show)),
    ].join("\n");
  },

  async add_recipes_to_shopping_list(api, args) {
    const { official, custom } = recipeIds(args);
    const { ids, notes } = await forServings(api, official, args.servings);
    const items = await api.addToShoppingList(ids, custom);
    return `Added ${ids.length + custom.length} recipe(s) to the shopping list (${items} ingredient items).${notes.join("")}`;
  },

  async remove_recipes_from_shopping_list(api, args) {
    const { official, custom } = recipeIds(args);
    await api.removeFromShoppingList(official, custom);
    return `Removed ${official.length + custom.length} recipe(s) from the shopping list.`;
  },

  async add_shopping_list_items(api, { items }) {
    const names = (typeof items === "string" ? items.split("\n") : (items as string[])).map(oneLine).filter(Boolean);
    if (!names.length) throw new ToolError("Provide at least one item name.");
    if (names.length > MAX_IDS) throw new ToolError(`Too many items: at most ${MAX_IDS} per call.`);
    const long = names.find((n) => n.length > MAX_NAME_LENGTH);
    if (long) throw new ToolError(`Item names are limited to ${MAX_NAME_LENGTH} characters: '${long}'`);
    const added = await api.addItems(names);
    return ["Added:", ...added.map((i) => `  - ${oneLine(i.name)} | ID: ${i.id}`)].join("\n");
  },

  async edit_shopping_list_items(api, args) {
    const items = (args.items as { id: string; name: string }[]).map((i) => ({
      id: validId(i.id, "item ID"),
      name: oneLine(i.name),
    }));
    if (!items.length || items.some((i) => !i.name))
      throw new ToolError("Provide at least one item to rename, each with a name.");
    const { additional } = await api.shoppingList();
    const missing = items.filter((i) => !additional.some((a) => a.id === i.id));
    if (missing.length)
      throw new ToolError(
        `Not items added by hand: ${missing.map((i) => i.id).join(", ")}. Recipe ingredients are read-only in Cookidoo; ` +
          "to substitute one, tick it off with mark_shopping_list_items and add the replacement with add_shopping_list_items.",
      );
    const renamed = await api.renameItems(items);
    return ["Renamed:", ...renamed.map((i) => `  - ${oneLine(i.name)} | ID: ${i.id}`)].join("\n");
  },

  async mark_shopping_list_items(api, args) {
    const ids = validIds(args.item_ids, "item ID", "Provide at least one item ID.");
    const { ingredients, additional } = await api.shoppingList();
    const fromRecipes = ids.filter((id) => ingredients.some((i) => i.id === id));
    const byHand = ids.filter((id) => !fromRecipes.includes(id) && additional.some((i) => i.id === id));
    const missing = ids.filter((id) => !fromRecipes.includes(id) && !byHand.includes(id));
    if (missing.length)
      throw new ToolError(`Not on the shopping list: ${missing.join(", ")}. Check the IDs with get_shopping_list.`);
    await api.markItems(fromRecipes, byHand, args.owned);
    return `${args.owned ? "Ticked off" : "Unticked"} ${ids.length} item(s).`;
  },

  async remove_shopping_list_items(api, args) {
    const ids = validIds(args.item_ids, "item ID", "Provide at least one item ID.");
    await api.removeItems(ids);
    return `Removed ${ids.length} item(s) from the shopping list.`;
  },

  async clear_shopping_list(api, { confirm }) {
    requireConfirm(confirm, "delete every recipe and item on the shopping list");
    await api.clearShoppingList();
    return "The shopping list is now empty.";
  },

  async get_meal_plan_week(api, args, today) {
    const day = args.day ?? today;
    const span = `${day} to ${addDays(day, 6)}`;
    const planned = (await api.week(day)).filter((d) => d.recipes.length || d.customIds.length);
    if (!planned.length) return `Nothing planned from ${span}.`;
    // Cookidoo gives only the IDs of some custom recipes
    const unnamed = planned.some((d) => d.customIds.some((id) => !d.recipes.some((r) => r.id === id)));
    const own = unnamed ? await api.customRecipes().catch(() => []) : [];
    const result = [`Meal plan from ${span}:`];
    for (const d of planned) {
      result.push("", `${oneLine(d.id)} (${oneLine(d.title)}):`);
      for (const r of d.recipes)
        result.push(`  - ${oneLine(r.name)} | ${r.custom ? "custom recipe" : "recipe"} ID: ${r.id}`);
      for (const id of d.customIds.filter((c) => !d.recipes.some((r) => r.id === c))) {
        const name = own.find((r) => r.id === id)?.name;
        result.push(
          name ? `  - ${oneLine(name)} | custom recipe ID: ${id}` : `  - (custom recipe, not found) | custom recipe ID: ${id}`,
        );
      }
    }
    return result.join("\n");
  },

  async add_to_meal_plan(api, args) {
    const { official, custom } = recipeIds(args);
    const { ids, notes } = await forServings(api, official, args.servings);
    if (ids.length) await api.plan(args.day, ids, false);
    if (custom.length) await api.plan(args.day, custom, true);
    return `Planned ${ids.length + custom.length} recipe(s) on ${args.day}.${notes.join("")}`;
  },

  async remove_from_meal_plan(api, args) {
    const { official, custom } = recipeIds(args);
    for (const id of official) await api.unplan(args.day, id, false);
    for (const id of custom) await api.unplan(args.day, id, true);
    return `Removed ${official.length + custom.length} recipe(s) from ${args.day}.`;
  },

  async move_in_meal_plan(api, args) {
    const id = validId(args.recipe_id);
    const { from_day: from, to_day: to } = args;
    if (from === to) return `Nothing to do: ${id} is already planned on ${to}.`;
    const planned = async (day: string) => {
      const entry = (await api.week(day)).find((d) => d.id === day);
      const custom = Boolean(entry?.customIds.includes(id) || entry?.recipes.some((r) => r.id === id && r.custom));
      return { found: custom || Boolean(entry?.recipes.some((r) => r.id === id)), custom };
    };
    const { found, custom } = await planned(from);
    if (!found) throw new ToolError(`${id} is not planned on ${from}: check get_meal_plan_week.`);
    const alreadyThere = (await planned(to)).found;
    // Add first, then remove, so that a failure never loses the recipe
    if (!alreadyThere) await api.plan(to, [id], custom);
    try {
      await api.unplan(from, id, custom);
    } catch (error) {
      const cause = (error as Error).message;
      if (!alreadyThere)
        try {
          await api.unplan(to, id, custom);
        } catch (rollback) {
          throw new ToolError(
            `Move failed and could not be rolled back: ${id} is now planned on both ${from} and ${to}. Remove it from ` +
              `one day with remove_from_meal_plan. Cause: ${cause}; rollback: ${(rollback as Error).message}`,
          );
        }
      throw new ToolError(`Move failed, nothing changed: ${id} is still planned on ${from}. Cause: ${cause}`);
    }
    return `Moved ${custom ? "custom recipe" : "recipe"} ${id} from ${from} to ${to}.`;
  },

  async list_collections(api, { kind, page }) {
    const sections: string[] = [];
    for (const k of kind === "all" ? ["custom", "managed"] : [kind]) {
      const { collections, count, pages } = await api.collections(k === "managed", page);
      const section = [`${k === "custom" ? "My collections" : "Followed collections"} (${count}):`];
      section.push(...collections.flatMap(describeCollection));
      if (!collections.length) section.push(count ? "  (none on this page)" : "  (none)");
      if (count)
        section.push(
          page + 1 < pages
            ? `Page ${page + 1} of ${pages}. More results: call again with page=${page + 1}.`
            : `Page ${page + 1} of ${Math.max(pages, 1)}.`,
        );
      sections.push(section.join("\n"));
    }
    return sections.join("\n\n");
  },

  async follow_collection(api, args) {
    const c = await api.follow(validId(args.collection_id, "collection ID"));
    return `Now following '${oneLine(c.name)}' (ID: ${c.id}).`;
  },

  async unfollow_collection(api, args) {
    const id = validId(args.collection_id, "collection ID");
    await api.unfollow(id);
    return `Unfollowed collection ${id}.`;
  },

  async create_collection(api, args) {
    const name = oneLine(args.name);
    if (!name) throw new ToolError("The collection name must not be empty.");
    const c = await api.createCollection(name);
    return `Collection '${oneLine(c.name)}' created.\nCollection ID: ${c.id}`;
  },

  async delete_collection(api, args) {
    const id = validId(args.collection_id, "collection ID");
    requireConfirm(args.confirm, `delete the collection ${id}`);
    await api.deleteCollection(id);
    return `Collection ${id} deleted.`;
  },

  async add_to_collection(api, args) {
    const id = validId(args.collection_id, "collection ID");
    const ids = validIds(args.recipe_ids);
    const c = await api.addToCollection(id, ids);
    return `Added ${ids.length} recipe(s) to '${oneLine(c.name)}'.`;
  },

  async remove_from_collection(api, args) {
    const id = validId(args.collection_id, "collection ID");
    const ids = validIds(args.recipe_ids);
    for (const recipe of ids) await api.removeFromCollection(id, recipe);
    return `Removed ${ids.length} recipe(s) from collection ${id}.`;
  },
};

// --- Calling a tool --------------------------------------------------------------------------

/** Fill in defaults, accept numbers and booleans written as text, and check the schema. */
export function checkArguments(schema: Json, given: Json): Json {
  const args: Json = { ...given };
  for (const [name, property] of Object.entries<Json>(schema.properties ?? {})) {
    if (args[name] === undefined && "default" in property) args[name] = property.default;
    const types = [property, ...(property.anyOf ?? [])].map((s) => s.type);
    if (typeof args[name] !== "string" || types.includes("string")) continue;
    if (types.includes("integer") && /^\d+$/.test(args[name])) args[name] = Number(args[name]);
    if (types.includes("boolean") && /^(true|false)$/i.test(args[name])) args[name] = /^true$/i.test(args[name]);
  }
  // Steps are checked with RecipeSchema, whose messages say what is wrong with a setting
  const { steps, ...properties } = schema.properties ?? {};
  const { steps: _, ...rest } = args;
  const checked = steps ? rest : args;
  const required = (schema.required ?? []).filter((name: string) => name !== "steps" || !steps);
  if (steps && !Array.isArray(args.steps) && typeof args.steps !== "string")
    throw new ToolError("Invalid arguments: steps must be a list or text.");
  const { valid, errors } = new Validator({ ...schema, properties, required }, "2020-12", false).validate(checked);
  if (!valid) {
    const reasons = errors.filter((e) => e.keyword !== "properties").map((e) => `${e.instanceLocation.slice(2)}: ${e.error}`);
    throw new ToolError(`Invalid arguments:\n${[...new Set(reasons)].map((r) => `- ${r.replace(/^: /, "")}`).join("\n")}`);
  }
  return args;
}

export async function callTool(api: () => Cookidoo, name: string, given: Json, today: string) {
  try {
    const definition = generated.tools.find((t) => t.name === name);
    if (!definition || !TOOLS[name]) throw new ToolError(`Unknown tool: ${name}`);
    const answer = await TOOLS[name](api(), checkArguments(definition.inputSchema, given), today);
    return { content: [answer].flat().map((text) => ({ type: "text" as const, text })) };
  } catch (error) {
    if (!(error instanceof ToolError) && !(error instanceof HttpError)) console.error(name, (error as Error).message);
    const text = error instanceof ToolError ? error.message : `${name} failed: ${(error as Error).message}`;
    return { content: [{ type: "text" as const, text }], isError: true };
  }
}
