/**
 * Custom recipes: validation, Thermomix rules per device, and conversion of structured steps to
 * and from Cookidoo's annotations. A port of schemas.py, devices.py and guided.py; the results
 * are compared with the Python code in test/recipes.test.ts. Parts derive from
 * tobilektri/mcp-cookidoo (MIT), see NOTICE.
 */
import { z } from "zod";

export type Json = Record<string, any>;

export const DEVICES = ["TM5", "TM6", "TM7"] as const;
export type Device = (typeof DEVICES)[number];
export const DEFAULT_DEVICE: Device = "TM6";

const PLACEHOLDER = "{settings}";
const MAX_TIME = 359940;
const MAX_MINUTES = 30 * 24 * 60;

// --- Schemas ---------------------------------------------------------------------------------

const SPEEDS = ["soft", "0.5", "1", "1.5", "2", "2.5", "3", "3.5", "4", "4.5", "5", "5.5", "6", "6.5", "7", "7.5", "8", "8.5", "9", "9.5", "10"] as const;
const TEMPERATURES = ["37", "40", "45", "50", "55", "60", "65", "70", "75", "80", "85", "90", "95", "98", "100", "105", "110", "115", "120", "140", "145", "150", "155", "160", "varoma"] as const;
const UP_TO_120 = TEMPERATURES.slice(0, 19) as unknown as readonly ["37", ...string[]];
const TURBO_TIMES = [0.5, 1, 2];
const PULSE_COUNTS = [1, 2, 3, 4, 5, 6, 7, 8, 9];
export const MODES = ["dough", "browning", "steaming", "turbo", "rice_cooker", "warm_up", "blend"] as const;

/** Models often write "speed": 1 or "time": "180"; both are unambiguous, so accept them. */
const text = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (typeof v === "number" ? String(v) : v), schema);
const number = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (typeof v === "string" && /^\d+(\.\d+)?$/.test(v) ? Number(v) : v), schema);

const time = (max: number) => number(z.int().min(1).max(max));
const speed = text(z.enum(SPEEDS));

const SettingsSchema = z.preprocess(
  (v) => (v && typeof v === "object" && !("mode" in v) ? { mode: "manual", ...v } : v),
  z.discriminatedUnion("mode", [
    z.strictObject({
      mode: z.literal("manual"),
      time: time(MAX_TIME),
      temperature: text(z.enum([...UP_TO_120, "varoma"]).nullable()).default(null),
      speed,
      reverse: z.boolean().default(false),
    }),
    z.strictObject({ mode: z.literal("dough"), time: time(MAX_TIME) }),
    z.strictObject({
      mode: z.literal("browning"),
      time: time(1800),
      temperature: text(z.enum(["140", "145", "150", "155", "160"])),
      power: z.enum(["gentle", "intense"]),
    }),
    z.strictObject({
      mode: z.literal("steaming"),
      time: time(MAX_TIME),
      speed: text(z.enum(SPEEDS.slice(0, 11) as unknown as readonly ["soft", ...string[]])),
      reverse: z.boolean().default(false),
      accessory: z.enum(["varoma", "simmering_basket", "varoma_and_simmering_basket"]).default("varoma"),
    }),
    z.strictObject({
      mode: z.literal("turbo"),
      time: number(z.union([z.literal(0.5), z.literal(1), z.literal(2)])),
      pulses: number(z.int().min(1).max(10)).default(1),
    }),
    z.strictObject({ mode: z.literal("rice_cooker") }),
    z.strictObject({ mode: z.literal("warm_up"), temperature: text(z.enum(UP_TO_120)), speed }),
    z.strictObject({ mode: z.literal("blend"), time: time(MAX_TIME), speed }),
  ]),
);
export type Settings = z.infer<typeof SettingsSchema>;

const StepSchema = z
  .strictObject({
    text: z.string().min(1),
    settings: z.array(SettingsSchema).default([]),
    ingredients: z.array(z.strictObject({ text: z.string().min(1), ingredient: z.string().min(1) })).default([]),
  })
  .superRefine((step, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    if (!step.settings.length && !step.ingredients.length)
      fail("a step object needs settings or ingredients; else use plain text");
    if (step.text.split(PLACEHOLDER).length - 1 !== step.settings.length)
      fail(`the text must contain one ${PLACEHOLDER} placeholder per entry of settings (${step.settings.length})`);
    for (const link of step.ingredients)
      if (!step.text.replaceAll(PLACEHOLDER, "\0").includes(link.text))
        fail(`ingredient link text '${link.text}' is not in the step text`);
  });
export type Step = z.infer<typeof StepSchema>;

const minutes = (fallback: number) => number(z.int().min(1).max(MAX_MINUTES)).default(fallback);

export const RecipeSchema = z
  .object({
    name: z.string().min(1).max(200),
    ingredients: z.array(z.string()).min(1),
    steps: z.array(z.union([z.string(), StepSchema])).min(1),
    servings: number(z.int().min(1).max(200)).default(4),
    prep_time: minutes(30),
    total_time: minutes(60),
    hints: z.array(z.string()).nullable().default(null),
  })
  .superRefine((recipe, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    recipe.steps.forEach((step, i) => {
      if (typeof step === "string") {
        if (step.includes(PLACEHOLDER)) fail(`Step ${i + 1}: ${PLACEHOLDER} needs a step object with its settings`);
        return;
      }
      for (const link of step.ingredients)
        if (!recipe.ingredients.includes(link.ingredient))
          fail(`Step ${i + 1}: '${link.ingredient}' is not in the ingredient list`);
    });
    if (recipe.prep_time > recipe.total_time) fail("prep_time must not exceed total_time");
  });
export type Recipe = z.infer<typeof RecipeSchema>;

// --- Rules per device ------------------------------------------------------------------------

const MANUAL_MAX_TIME = 5940;
const TIME_GRID = [[300, 10], [1200, 30], [MANUAL_MAX_TIME, 60]] as const;
const celsius = (low: number, high: number): string[] =>
  TEMPERATURES.filter((t) => t !== "varoma" && Number(t) >= low && Number(t) <= high);

interface ModeRule {
  devices: Device[];
  time?: [number, number];
  speeds?: string[];
  temperatures?: string[];
}
const BOTH: Device[] = ["TM6", "TM7"];
export const MODE_RULES: Record<string, ModeRule> = {
  dough: { devices: BOTH, time: [1, 1200] },
  turbo: { devices: BOTH },
  blend: { devices: BOTH, time: [10, 300], speeds: ["6", "6.5", "7", "7.5", "8"] },
  warm_up: { devices: BOTH, speeds: ["soft", "1", "2"], temperatures: celsius(37, 90) },
  rice_cooker: { devices: BOTH },
  steaming: { devices: ["TM7"], time: [1, MANUAL_MAX_TIME] },
  browning: { devices: ["TM7"], time: [1, 1800] },
};

/** What the Cookidoo editor offers. It can only restrict the rules above, never widen them. */
export interface Catalog {
  modes: string[];
  tm7Only: string[];
  speeds: string[];
  temperatures: string[];
  turboTimes: number[];
  pulseCounts: number[];
  note: string;
}
export const BUILTIN_CATALOG: Catalog = {
  modes: [...MODES],
  tm7Only: ["browning", "steaming"],
  speeds: [...SPEEDS],
  temperatures: [...TEMPERATURES],
  turboTimes: TURBO_TIMES,
  pulseCounts: PULSE_COUNTS,
  note: "built-in list (cookidoo.de editor, 2026-10-20)",
};

export function modeDevices(catalog: Catalog, mode: string): Device[] {
  if (!catalog.modes.includes(mode) || !MODE_RULES[mode]) return [];
  const { devices } = MODE_RULES[mode];
  return catalog.tm7Only.includes(mode) && devices.includes("TM7") ? ["TM7"] : devices;
}
export const availableModes = (catalog: Catalog, device: Device): string[] =>
  MODES.filter((m) => modeDevices(catalog, m).includes(device));

export function describeTime(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  const rest = seconds % 60;
  return `${Math.floor(seconds / 60)} min${rest ? ` ${rest} s` : ""}`;
}

function offGrid(seconds: number): boolean {
  for (const [limit, step] of TIME_GRID) if (seconds <= limit) return seconds > 60 && seconds % step !== 0;
  return true;
}

function checkSettings(s: Settings, device: Device, catalog: Catalog): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const oneOf = (what: string, value: string, allowed: readonly string[], offered: string[]) => {
    const values = allowed.filter((v) => offered.includes(v));
    if (!values.includes(value)) errors.push(`${what} must be one of ${values.map((v) => `"${v}"`).join(", ")}`);
  };
  const speedOk = (value: string, allowed: readonly string[] = SPEEDS) => oneOf("speed", value, allowed, catalog.speeds);
  const temperatureOk = (value: string, allowed: string[]) =>
    oneOf("temperature", value, allowed, catalog.temperatures);

  if (s.mode === "manual") {
    if (s.time > MANUAL_MAX_TIME) errors.push(`time must be at most ${describeTime(MANUAL_MAX_TIME)}`);
    else if (offGrid(s.time))
      warnings.push(
        `${describeTime(s.time)} is not on the editor's time grid (up to 5 min in 10 s steps, up to 20 min in 30 s steps, then whole minutes)`,
      );
    if (s.temperature !== null) {
      if (s.temperature === "varoma" && device !== "TM6")
        errors.push(
          `"varoma" as a temperature is only available on the TM6${device === "TM7" ? ' (use mode "steaming")' : ""}`,
        );
      else temperatureOk(s.temperature, [...celsius(37, 120), ...(device === "TM6" ? ["varoma"] : [])]);
      if (s.speed !== "soft" && Number(s.speed) > 6) errors.push("with a temperature, speed must be at most 6");
    }
    speedOk(s.speed);
    return { errors, warnings };
  }

  const devices = modeDevices(catalog, s.mode);
  if (!devices.includes(device)) {
    if (!catalog.modes.includes(s.mode)) errors.push(`Cookidoo no longer offers the "${s.mode}" mode`);
    else if (device === "TM5") errors.push("the TM5 supports manual settings only (time, temperature, speed)");
    else {
      const available = availableModes(catalog, device).map((m) => `"${m}"`).join(", ");
      errors.push(
        `"${s.mode}" is not available on the ${device} (only on the ${devices.join("/")}); modes for the ${device}: ${available}`,
      );
    }
    return { errors, warnings };
  }

  const rule = MODE_RULES[s.mode];
  if (s.mode === "turbo") {
    if (!catalog.turboTimes.includes(s.time)) errors.push(`time must be one of ${catalog.turboTimes.join(", ")}`);
    if (s.pulses > 1) {
      if (device !== "TM7") errors.push("turbo pulses are only available on the TM7; use 1 pulse");
      else if (!catalog.pulseCounts.includes(s.pulses))
        errors.push(`pulses must be between ${Math.min(...catalog.pulseCounts)} and ${Math.max(...catalog.pulseCounts)}`);
    }
  } else if ("time" in s && rule.time && (s.time < rule.time[0] || s.time > rule.time[1]))
    errors.push(`time must be between ${describeTime(rule.time[0])} and ${describeTime(rule.time[1])}`);
  if (s.mode === "blend" || s.mode === "steaming" || s.mode === "warm_up") speedOk(s.speed, rule.speeds);
  if (s.mode === "warm_up") temperatureOk(s.temperature, rule.temperatures ?? []);
  if (s.mode === "browning") temperatureOk(s.temperature, celsius(140, 160));
  return { errors, warnings };
}

/** Errors and warnings of a recipe's steps on a device, prefixed with the step number. */
export function checkSteps(steps: (string | Step)[], device: Device, catalog: Catalog = BUILTIN_CATALOG) {
  const errors: string[] = [];
  const warnings: string[] = [];
  steps.forEach((step, i) => {
    if (typeof step === "string") return;
    step.settings.forEach((settings, j) => {
      const where = `Step ${i + 1}${step.settings.length > 1 ? `, setting ${j + 1}` : ""} (${settings.mode}): `;
      const result = checkSettings(settings, device, catalog);
      errors.push(...result.errors.map((e) => where + e));
      warnings.push(...result.warnings.map((w) => where + w));
    });
  });
  return { errors, warnings };
}

// --- Cookidoo pages (untrusted: only known names and values are taken) -----------------------

const attribute = (tag: string, name: string): string | undefined =>
  new RegExp(`\\s${name}(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>/]+))|(?=[\\s>/]))`, "i")
    .exec(tag)
    ?.slice(1)
    .find((v) => v !== undefined) ?? (new RegExp(`\\s${name}(?=[\\s>/=])`, "i").test(tag) ? "" : undefined);

/** The mode catalog from a recipe editor page. Throws if the page offers no known mode. */
export function parseEditorHtml(html: string): Catalog {
  const radios = (section: string): Map<string, string> => {
    const found = new Map<string, string>();
    for (const [, inner] of html.matchAll(new RegExp(`<${section}[\\s>]([\\s\\S]*?)</${section}>`, "g")))
      for (const [tag] of inner.matchAll(/<input\b[^>]*>/g))
        if (attribute(tag, "type") === "radio") found.set(attribute(tag, "value") ?? "", attribute(tag, "id") ?? "");
    return found;
  };
  const known = (section: string, allowed: readonly string[]) => {
    const values = radios(section);
    const found = allowed.filter((v) => values.has(v));
    return found.length ? found : [...allowed];
  };
  const numbers = (section: string, allowed: number[]) => {
    const values = [...radios(section).keys()].filter(Boolean).map(Number);
    const found = allowed.filter((v) => values.includes(v));
    return found.length ? found : allowed;
  };
  const modeIds = radios("cr-tts-mode");
  const modes = MODES.filter((m) => modeIds.has(m));
  if (!modes.length) throw new Error("the editor page offers no known Thermomix mode");
  const tm7Labels = new Set(
    [...html.matchAll(/<label\b[^>]*>/g)]
      .map(([tag]) => tag)
      .filter((tag) => attribute(tag, "tm7-mode") !== undefined)
      .map((tag) => attribute(tag, "for") ?? ""),
  );
  return {
    modes,
    tm7Only: modes.filter((m) => tm7Labels.has(modeIds.get(m)!)),
    speeds: known("cr-tts-speed", SPEEDS),
    temperatures: known("cr-tts-temperature", TEMPERATURES),
    turboTimes: numbers("cr-tts-time", TURBO_TIMES),
    pulseCounts: numbers("cr-tts-pulse-count", PULSE_COUNTS),
    note: "read from the Cookidoo recipe editor",
  };
}

/** Servings → recipe ID, from the serving-size toggle of a recipe page. */
export function parseServingVariants(html: string, recipeId: string): Map<number, string> {
  const variants = new Map<number, string>();
  const section = html.indexOf('id="serving-size-section"');
  const start = section < 0 ? -1 : html.indexOf("<core-toggle-button", section);
  const end = start < 0 ? -1 : html.indexOf("</core-toggle-button>", start);
  if (end < 0) return variants;
  for (const [, attrs, inner] of html.slice(start, end).matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)) {
    const servings = /core-toggle-button__content">\s*(\d{1,3})\s*</.exec(inner);
    if (!servings) continue;
    const link = /href="\/recipes\/recipe\/[^/"]+\/(r[A-Za-z0-9]{1,30})"/.exec(attrs);
    if (link) variants.set(Number(servings[1]), link[1]);
    else if (attrs.includes("core-toggle-button__item--checked")) variants.set(Number(servings[1]), recipeId);
  }
  return variants.size > 1 ? variants : new Map();
}

/** The sizes on the scaling buttons of the "adjust servings" page. */
export function parseScalableServings(html: string): number[] {
  const buttons = html.matchAll(
    /<button[^>]*serving-size-translation="(\d{1,3})\b[^"]*"[^>]*cr-scale-recipe__scaling-button/g,
  );
  return [...new Set([...buttons].map((m) => Number(m[1])))].sort((a, b) => a - b);
}

// --- Steps as Cookidoo stores them -----------------------------------------------------------

type Words = Record<string, string>;
const WORDS: Record<string, Words> = {
  fr: {
    speed: "vitesse", soft: "vitesse mijotage", reverse: "sens inverse", dough: "Pétrin", browning: "Rissolage",
    gentle: "doux", intense: "intense", steaming: "Cuisson vapeur", varoma: "Varoma",
    simmering_basket: "panier cuisson", varoma_and_simmering_basket: "Varoma et panier cuisson", turbo: "Turbo",
    pulses: "{n} fois", rice_cooker: "Rice cooker", warm_up: "Réchauffage", blend: "Mixage",
  },
  en: {
    speed: "speed", soft: "stirring speed", reverse: "reverse", dough: "Dough mode", browning: "Browning",
    gentle: "gentle", intense: "intense", steaming: "Steaming", varoma: "Varoma",
    simmering_basket: "simmering basket", varoma_and_simmering_basket: "Varoma and simmering basket", turbo: "Turbo",
    pulses: "{n} times", rice_cooker: "Rice cooker", warm_up: "Warm up", blend: "Blend",
  },
  de: {
    speed: "Stufe", soft: "Sanftrührstufe", reverse: "Linkslauf", dough: "Teig kneten", browning: "Anbraten",
    gentle: "Leicht", intense: "Intensiv", steaming: "Dampfgaren", varoma: "im Varoma",
    simmering_basket: "im Gareinsatz", varoma_and_simmering_basket: "in beidem", turbo: "Turbo", pulses: "{n}x",
    rice_cooker: "Reis kochen", warm_up: "Erwärmen", blend: "Pürieren", h: "Std.", min: "Min.", sec: "Sek.",
    decimal_speed: ",",
  },
  pt: {
    speed: "vel", soft: "vel colher", reverse: "inversa", dough: "Amassar", browning: "Temperaturas elevadas",
    gentle: "Suave", intense: "Intenso", steaming: "Vapor", varoma: "na Varoma", simmering_basket: "no cesto",
    varoma_and_simmering_basket: "em ambos", turbo: "Turbo", pulses: "{n} x", rice_cooker: "Arroz",
    warm_up: "Aquecer", blend: "Triturar", sec: "seg",
  },
};
const ACCESSORIES: Record<string, string> = {
  varoma: "Varoma",
  simmering_basket: "SimmeringBasket",
  varoma_and_simmering_basket: "VaromaAndSimmeringBasket",
};

/** Settings as written in the step, e.g. "3 min/120°C/vel 1". */
function render(s: Settings, language: string): string {
  const words = WORDS[language.split("-")[0].toLowerCase()] ?? WORDS.en;
  const speed = (v: string) =>
    v === "soft" ? words.soft : `${words.speed} ${v.replace(".", words.decimal_speed ?? ".")}`;
  const time = (seconds: number) => {
    const sec = words.sec ?? "sec";
    if (seconds < 1) return `${seconds} ${sec}`;
    const parts: [number, string][] = [
      [Math.floor(seconds / 3600), words.h ?? "h"],
      [Math.floor((seconds % 3600) / 60), words.min ?? "min"],
      [seconds % 60, sec],
    ];
    return parts.filter(([value]) => value).map(([value, unit]) => `${value} ${unit}`).join(" ");
  };
  const reverse = "reverse" in s && s.reverse ? [words.reverse] : [];
  const parts = ((): string[] => {
    switch (s.mode) {
      case "manual": {
        const temperature = s.temperature === "varoma" ? ["Varoma"] : s.temperature ? [`${s.temperature}°C`] : [];
        return [time(s.time), ...temperature, ...reverse, speed(s.speed)];
      }
      case "dough":
        return [words.dough, time(s.time)];
      case "browning":
        return [words.browning, time(s.time), `${s.temperature}°C`, words[s.power]];
      case "steaming":
        return [words.steaming, time(s.time), words[s.accessory], ...reverse, speed(s.speed)];
      case "turbo":
        return [words.turbo, time(s.time), ...(s.pulses > 1 ? [words.pulses.replace("{n}", String(s.pulses))] : [])];
      case "rice_cooker":
        return [words.rice_cooker];
      case "warm_up":
        return [words.warm_up, `${s.temperature}°C`, speed(s.speed)];
      case "blend":
        return [words.blend, time(s.time), speed(s.speed)];
    }
  })();
  return parts.join("/");
}

function annotationOf(s: Settings): Json {
  const c = (value: string) => ({ value, unit: "C" });
  switch (s.mode) {
    case "manual": {
      const data: Json = { time: s.time };
      if (s.temperature !== null) data.temperature = s.temperature === "varoma" ? { value: "varoma" } : c(s.temperature);
      data.speed = s.speed;
      if (s.reverse) data.direction = "CCW";
      return { type: "TTS", data };
    }
    case "browning": {
      const power = s.power === "gentle" ? "Gentle" : "Intense";
      return { type: "MODE", name: s.mode, data: { time: s.time, temperature: c(s.temperature), power } };
    }
    case "steaming": {
      const direction = s.reverse ? "CCW" : "CW";
      const accessory = ACCESSORIES[s.accessory];
      return { type: "MODE", name: s.mode, data: { time: s.time, speed: s.speed, direction, accessory } };
    }
    case "turbo":
      return { type: "MODE", name: s.mode, data: { time: s.time, ...(s.pulses > 1 ? { pulseCount: s.pulses } : {}) } };
    case "warm_up":
      return { type: "MODE", name: s.mode, data: { temperature: c(s.temperature), speed: s.speed } };
    default: {
      const { mode, ...data } = s;
      return { type: "MODE", name: mode, data };
    }
  }
}

/** A step as sent to Cookidoo. Positions are UTF-16 code units, like JavaScript's indices. */
export function toCookidooStep(step: string | Step, language: string): Json {
  if (typeof step === "string") return { type: "STEP", text: step };
  let result = step.text;
  const annotations: Json[] = [];
  for (const settings of step.settings) {
    const slot = render(settings, language);
    const offset = result.indexOf(PLACEHOLDER);
    if (result.slice(0, offset).includes(slot))
      throw new Error(`'${slot}' is written twice in one step: split the step`);
    result = result.slice(0, offset) + slot + result.slice(offset + PLACEHOLDER.length);
    annotations.push({ ...annotationOf(settings), position: { offset, length: slot.length } });
  }
  for (const link of step.ingredients)
    annotations.push({
      type: "INGREDIENT",
      data: { description: link.ingredient },
      position: { offset: result.indexOf(link.text), length: link.text.length },
    });
  return { type: "STEP", text: result, annotations };
}

function settingsOf(annotation: Json): Settings | null {
  const { data = {} } = annotation;
  const value: Json = annotation.type === "TTS" ? {} : { mode: annotation.name };
  const temperature =
    data.temperature && typeof data.temperature === "object"
      ? String(data.temperature.value ?? "").toLowerCase() || null
      : (data.temperature ?? null);
  if (annotation.type === "TTS") {
    Object.assign(value, { time: data.time, speed: data.speed, temperature, reverse: data.direction === "CCW" });
  } else {
    for (const [key, raw] of Object.entries<any>(data)) {
      if (key === "temperature") value.temperature = temperature;
      else if (key === "direction") value.reverse = raw === "CCW";
      else if (key === "power") value.power = String(raw).toLowerCase();
      else if (key === "pulseCount") value.pulses = raw;
      else if (key === "accessory")
        value.accessory = Object.keys(ACCESSORIES).find((name) => ACCESSORIES[name] === raw) ?? raw;
      else value[key] = raw;
    }
  }
  const parsed = SettingsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** A step from Cookidoo's JSON, and how many of its machine settings can't be represented. */
export function readStep(raw: unknown): { step: string | Step; lost: number } {
  if (typeof raw === "string") return { step: raw, lost: 0 };
  if (!raw || typeof raw !== "object") return { step: "", lost: 0 };
  const source = String((raw as Json).text ?? "");
  const annotations = (raw as Json).annotations;
  const found: { begin: number; end: number; settings: Settings }[] = [];
  const links: { begin: number; end: number; ingredient: string }[] = [];
  let lost = 0;
  for (const annotation of Array.isArray(annotations) ? annotations : []) {
    if (!annotation || typeof annotation !== "object") continue;
    const isLink = annotation.type === "INGREDIENT";
    const { offset: begin, length } = annotation.position ?? {};
    const end = begin + length;
    if (!Number.isInteger(begin) || !Number.isInteger(length) || begin < 0 || length < 0 || end > source.length) {
      if (!isLink) lost++;
      continue;
    }
    if (isLink) {
      const description = annotation.data?.description;
      const ingredient = description && typeof description === "object" ? description.text : description;
      if (typeof ingredient === "string") links.push({ begin, end, ingredient });
      continue;
    }
    const settings = settingsOf(annotation);
    if (settings) found.push({ begin, end, settings });
    else lost++;
  }
  const inOrder = (a: { begin: number; end: number }, b: { begin: number; end: number }) =>
    a.begin - b.begin || a.end - b.end;
  found.sort(inOrder);
  links.sort(inOrder);
  let rebuilt = "";
  let start = 0;
  const settings: Settings[] = [];
  for (const item of found) {
    if (item.begin < start) {
      lost++;
      continue;
    }
    rebuilt += source.slice(start, item.begin) + PLACEHOLDER;
    settings.push(item.settings);
    start = item.end;
  }
  const ingredients = links
    .filter((l) => l.end > l.begin && !found.some((f) => l.begin < f.end && f.begin < l.end))
    .map((l) => ({ text: source.slice(l.begin, l.end), ingredient: l.ingredient }));
  if (!settings.length && !ingredients.length) return { step: source, lost };
  return { step: { text: rebuilt + source.slice(start), settings, ingredients }, lost };
}
