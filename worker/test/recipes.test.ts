import assert from "node:assert/strict";
import { test } from "node:test";
import golden from "./golden.json" with { type: "json" };
import {
  checkSteps, parseEditorHtml, parseScalableServings, parseServingVariants, readStep, RecipeSchema, toCookidooStep,
  type Device, type Step,
} from "../src/recipes.ts";

test("steps are written and read back as in the reference results", () => {
  for (const { language, step, raw, back, lost } of golden.steps) {
    assert.deepEqual(toCookidooStep(step as Step, language), raw);
    assert.deepEqual(readStep(raw), { step: back, lost });
  }
});

test("device checks give the same errors and warnings as in the reference results", () => {
  for (const { device, settings, errors, warnings } of golden.checks) {
    const recipe = RecipeSchema.parse({ name: "x", ingredients: ["a"], steps: [{ text: "{settings}", settings: [settings] }] });
    assert.deepEqual(checkSteps(recipe.steps, device as Device), { errors, warnings });
  }
});

test("Cookidoo pages are parsed as in the reference results", () => {
  const { note, ...catalog } = parseEditorHtml(golden.editorHtml);
  assert.deepEqual(catalog, golden.catalog);
  assert.throws(() => parseEditorHtml("<html>login</html>"));
  assert.deepEqual(Object.fromEntries(parseServingVariants(golden.servingsHtml, "r1")), golden.variants);
  assert.deepEqual(parseScalableServings(golden.servingsHtml), golden.scalable);
});

test("unknown machine settings are counted as lost, the text stays", () => {
  const raw = { text: "Mexa 1 min.", annotations: [{ type: "MODE", name: "ferment", data: {}, position: { offset: 5, length: 5 } }] };
  assert.deepEqual(readStep(raw), { step: "Mexa 1 min.", lost: 1 });
});

test("invalid recipes are refused", () => {
  const base = { name: "x", ingredients: ["1 ovo"], steps: ["a"] };
  const ok = (extra: object) => RecipeSchema.safeParse({ ...base, ...extra }).success;
  assert.ok(ok({}));
  assert.ok(!ok({ prep_time: 90 }));
  assert.ok(!ok({ steps: ["{settings}"] }));
  assert.ok(!ok({ steps: [{ text: "a" }] }));
  assert.ok(!ok({ steps: [{ text: "o ovo", ingredients: [{ text: "o ovo", ingredient: "2 ovos" }] }] }));
  assert.ok(!ok({ steps: [{ text: "{settings}", settings: [{ time: 5, speed: "11" }] }] }));
  assert.ok(!ok({ steps: [{ text: "{settings}", settings: [{ time: 5, speed: "1", extra: 1 }] }] }));
  assert.ok(ok({ steps: [{ text: "{settings}", settings: [{ time: "5", speed: 1 }] }] }));
});
