"""
Export what the Worker shares with the Python server, so that both stay identical:

- src/generated.json: tool names, descriptions, input schemas and annotations, the recipe
  prompts, the Cookidoo sites and the HTML entities
- test/golden.json: reference results of the Python step rendering, checks and page parsers

Run it again after changing a tool or the Thermomix notation in the Python server:
    python worker/scripts/export_from_python.py
"""

import asyncio
import json
import sys
from html.entities import name2codepoint
from pathlib import Path

WORKER = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(WORKER.parent))

import cookidoo_api  # noqa: E402

import devices  # noqa: E402
import guided  # noqa: E402
import server  # noqa: E402
from cookidoo_service import parse_scalable_servings, parse_serving_variants  # noqa: E402
from schemas import Step  # noqa: E402

# Reads a file on the user's computer, which a Worker cannot do
EXCLUDED = {"upload_custom_recipe_image"}


def write(path: Path, data: object, **options: object) -> None:
    text = json.dumps(data, ensure_ascii=False, **options)  # type: ignore[arg-type]
    path.write_text(text + "\n", encoding="utf-8", newline="\n")


async def shared() -> dict:
    tools = []
    for tool in sorted(await server.mcp.list_tools(), key=lambda t: t.name):
        if tool.name in EXCLUDED:
            continue
        mcp = tool.to_mcp_tool()
        tools.append(
            {
                "name": mcp.name,
                "description": mcp.description,
                "inputSchema": mcp.input_schema,
                "annotations": mcp.annotations.model_dump(exclude_none=True)
                if mcp.annotations
                else {},
            }
        )
    files = {"en": "prompt.md", **server.PROMPT_FILES}
    sites = json.loads(
        (Path(cookidoo_api.__file__).parent / "localization.json").read_text(encoding="utf-8")
    )
    return {
        "version": server.VERSION,
        "instructions": server.mcp.instructions,
        "tools": tools,
        "prompts": {
            language: (server.PROMPTS_DIR / name).read_text(encoding="utf-8")
            for language, name in files.items()
        },
        "sites": {f"{s['country_code']} {s['language']}": s["url"].split("/")[2] for s in sites},
        "entities": {name: chr(code) for name, code in name2codepoint.items()},
    }


SETTINGS: list[dict] = [
    {"time": 200, "temperature": "120", "speed": "1"},
    {"time": 5, "speed": "0.5", "reverse": True},
    {"time": 3725, "temperature": "varoma", "speed": "soft"},
    {"time": 65, "speed": "10", "temperature": "100"},
    {"time": 6000, "speed": "4"},
    {"mode": "dough", "time": 120},
    {"mode": "dough", "time": 1260},
    {"mode": "browning", "time": 600, "temperature": "160", "power": "gentle"},
    {"mode": "browning", "time": 90, "temperature": "140", "power": "intense"},
    {"mode": "steaming", "time": 1200, "speed": "1", "accessory": "varoma"},
    {
        "mode": "steaming",
        "time": 60,
        "speed": "soft",
        "reverse": True,
        "accessory": "varoma_and_simmering_basket",
    },
    {"mode": "turbo", "time": 0.5},
    {"mode": "turbo", "time": 2, "pulses": 3},
    {"mode": "turbo", "time": 1, "pulses": 10},
    {"mode": "rice_cooker"},
    {"mode": "warm_up", "temperature": "65", "speed": "soft"},
    {"mode": "warm_up", "temperature": "95", "speed": "3"},
    {"mode": "blend", "time": 60, "speed": "8"},
    {"mode": "blend", "time": 5, "speed": "9"},
]
SERVINGS_HTML = (
    '<div id="serving-size-section"><core-toggle-button>'
    '<a href="/recipes/recipe/pt-PT/r764669"><span class="core-toggle-button__content">2</span></a>'
    '<a class="core-toggle-button__item--checked"><span class="core-toggle-button__content"> 4 '
    "</span></a></core-toggle-button></div>"
    '<button serving-size-translation="6 porções" class="cr-scale-recipe__scaling-button">'
    '<button serving-size-translation="2 porções" class="cr-scale-recipe__scaling-button">'
)
EDITOR_HTML = (
    '<cr-tts-mode><input type="radio" id="m1" value="turbo"><label for="m1">x</label>'
    '<input value="steaming" id="m2" type="radio"/><label tm7-mode for="m2">y</label>'
    '<input type="radio" id="m3" value="unknown"></cr-tts-mode>'
    '<cr-tts-speed><input type="radio" value="soft"><input type="radio" value="1"></cr-tts-speed>'
    '<cr-tts-time><input type="radio" value="0.5"><input type="radio" value="2"></cr-tts-time>'
)


def golden() -> dict:
    ingredient = "1 cebola 🧅"
    cases = []
    for language in ("pt-PT", "de-DE", "fr-FR", "en-GB", "es-ES"):
        for settings in SETTINGS:
            step = Step.model_validate(
                {
                    "text": "🍲 Junte a cebola e refogue {settings}. Sirva.",
                    "settings": [settings],
                    "ingredients": [{"text": "a cebola", "ingredient": ingredient}],
                }
            )
            raw = cookidoo_api.Cookidoo._process_recipe_steps(
                [guided.to_instruction(step, language)], [ingredient]
            )[0]
            back, lost = guided.read_step(raw)
            cases.append(
                {
                    "language": language,
                    "step": step.model_dump(),
                    "raw": raw,
                    "back": back if isinstance(back, str) else back.model_dump(),
                    "lost": lost,
                }
            )
    checks = [
        {"device": device, "settings": settings, "errors": errors, "warnings": warnings}
        for device in devices.DEVICES
        for settings in SETTINGS
        for errors, warnings in [
            devices.check_steps(
                [Step.model_validate({"text": "{settings}", "settings": [settings]})],
                device,
            )
        ]
    ]
    catalog = devices.parse_editor_html(EDITOR_HTML)
    return {
        "steps": cases,
        "checks": checks,
        "editorHtml": EDITOR_HTML,
        "catalog": {
            "modes": [m for m in devices.MODES if m in catalog.modes],
            "tm7Only": [m for m in devices.MODES if m in catalog.tm7_only],
            "speeds": catalog.speeds,
            "temperatures": catalog.temperatures,
            "turboTimes": catalog.turbo_times,
            "pulseCounts": catalog.pulse_counts,
        },
        "servingsHtml": SERVINGS_HTML,
        "variants": {str(k): v for k, v in parse_serving_variants(SERVINGS_HTML, "r1").items()},
        "scalable": parse_scalable_servings(SERVINGS_HTML),
    }


if __name__ == "__main__":
    write(WORKER / "src" / "generated.json", asyncio.run(shared()), indent=1)
    write(WORKER / "test" / "golden.json", golden(), indent=1)
