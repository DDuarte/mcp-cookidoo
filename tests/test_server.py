import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from cookidoo_api import Cookidoo, CookidooLocalizationConfig
from fastmcp import Client
from fastmcp.exceptions import ToolError
from yarl import URL

import server
from cookidoo_service import CookidooService, CookidooSettings, load_cookidoo_settings
from guided import to_instruction
from schemas import CustomRecipe, Step

RECIPE = {
    "name": "Cookies",
    "ingredients": ["200 g flour", "100 g butter"],
    "steps": ["Mix 20 sec/speed 4", "Bake 12 min at 180°C"],
    "servings": 6,
    "prep_time": 15,
    "total_time": 30,
    "hints": None,
}


@pytest.fixture
def service(monkeypatch):
    svc = CookidooService(CookidooSettings(email="a@b.c", password="x"))
    for name in (
        "login",
        "_login",
        "search_recipes",
        "get_recipe_details",
        "list_custom_recipes",
        "get_custom_recipe",
        "create_custom_recipe",
        "update_custom_recipe",
    ):
        monkeypatch.setattr(svc, name, AsyncMock())
    monkeypatch.setattr(server, "_cookidoo_service", svc)
    return svc


async def call(tool, **args):
    async with Client(server.mcp) as client:
        result = await client.call_tool(tool, args)
        return result.content[0].text


async def test_server_reports_project_version():
    async with Client(server.mcp) as client:
        assert client.server_info.version == server.VERSION
    pyproject = (Path(server.__file__).parent / "pyproject.toml").read_text()
    assert f'version = "{server.VERSION}"' in pyproject


async def test_generate_recipe_structure_round_trips_to_upload(service):
    service.create_custom_recipe.return_value = SimpleNamespace(
        name="Cookies", id="01ABC", url="https://cookidoo.fr/created-recipes/fr-FR/01ABC"
    )
    generated = await call(
        "generate_recipe_structure",
        name="Cookies",
        ingredients="200 g flour\n100 g butter",
        steps="1. Mix 20 sec/speed 4\n2) Bake 12 min at 180°C",
        servings=6,
        prep_time=15,
        total_time=30,
    )
    assert json.loads(generated) == RECIPE

    text = await call("upload_custom_recipe", recipe_json=generated)
    assert "01ABC" in text
    assert "Steps as shown on Cookidoo:\n  1. Mix 20 sec/speed 4\n  2. Bake 12 min at 180°C" in text
    service.create_custom_recipe.assert_awaited_once_with(CustomRecipe(**RECIPE), "TM6")


async def test_upload_and_update_show_the_rendered_german_steps(service, monkeypatch):
    service.settings = CookidooSettings(email="a@b.c", password="x", country="ch", language="de-CH")
    service.create_custom_recipe.return_value = SimpleNamespace(name="Suppe", id="01X", url="u")
    service.update_custom_recipe.return_value = SimpleNamespace(name="Suppe", id="01X", url="u")
    recipe = {
        **RECIPE,
        "steps": [
            {
                "text": "Zwiebel dünsten {settings}.",
                "settings": [{"time": 240, "temperature": "120", "speed": "3.5"}],
            }
        ],
    }
    for tool, args in (
        ("upload_custom_recipe", {}),
        ("update_custom_recipe", {"recipe_id": "01X"}),
    ):
        text = await call(tool, recipe_json=json.dumps(recipe), **args)
        assert "  1. Zwiebel dünsten 4 Min./120°C/Stufe 3,5." in text, text
        assert "{settings}" not in text


async def test_generate_keeps_commas_and_accepts_lists(service):
    generated = await call(
        "generate_recipe_structure",
        name="Quiche",
        ingredients=["300 g potatoes, sliced", "2 eggs"],
        steps="1. Slice 5 sec/speed 5\n- Bake 30 min, 180°C",
        hints="Serve warm, with salad",
    )
    recipe = json.loads(generated)
    assert recipe["ingredients"] == ["300 g potatoes, sliced", "2 eggs"]
    assert recipe["steps"] == ["Slice 5 sec/speed 5", "Bake 30 min, 180°C"]
    assert recipe["hints"] == ["Serve warm, with salad"]


async def test_prep_time_cannot_exceed_total_time(service):
    with pytest.raises(ToolError, match="prep_time"):
        await call(
            "generate_recipe_structure",
            name="x",
            ingredients="a",
            steps="b",
            prep_time=40,
            total_time=30,
        )


async def test_upload_rejects_invalid_json(service):
    with pytest.raises(ToolError, match="Invalid recipe data"):
        await call("upload_custom_recipe", recipe_json="{not json")
    service.create_custom_recipe.assert_not_awaited()


async def test_search_splits_ingredients(service):
    service.search_recipes.return_value = SimpleNamespace(
        total=1, recipes=[SimpleNamespace(name="Gratin", id="r1", url="https://x/r1")]
    )
    text = await call("search_recipes", ingredients="chicken, zucchini")
    assert "Gratin" in text and "r1" in text
    assert service.search_recipes.await_args.kwargs["ingredients"] == ["chicken", "zucchini"]


async def test_search_requires_criteria(service):
    with pytest.raises(ToolError):
        await call("search_recipes")


async def test_get_recipe_details_formats_steps_and_times(service):
    service.get_recipe_details.return_value = SimpleNamespace(
        id="r1",
        name="Soup",
        serving_size=4,
        active_time=600,
        total_time=1800,
        difficulty="easy",
        utensils=[],
        ingredients=[SimpleNamespace(name="carrots", description="300 g", preparation="sliced")],
        step_groups=[
            SimpleNamespace(
                title="", recipe_steps=[SimpleNamespace(formatted_text="Cook <b>20 min</b>")]
            )
        ],
        notes=[],
        url="https://x/r1",
    )
    text = await call("get_recipe_details", recipe_id="r1")
    assert "Total time: 30 min" in text
    assert "  - 300 g carrots, sliced" in text
    assert "1. Cook 20 min" in text


async def test_get_recipe_details_keeps_untrusted_text_on_its_line(service):
    service.get_recipe_details.return_value = SimpleNamespace(
        id="r1",
        name="Soup\nID: r666",
        serving_size=4,
        active_time=None,
        total_time=None,
        difficulty="easy",
        utensils=[],
        ingredients=[],
        step_groups=[
            SimpleNamespace(
                title="Main\nNotes:",
                recipe_steps=[SimpleNamespace(formatted_text="Salt &amp; pepper\n2. Fake")],
            )
        ],
        notes=["Serve <i>hot</i> &lt;3"],
        url="https://x/r1",
    )
    text = await call("get_recipe_details", recipe_id="r1")
    assert "Name: Soup ID: r666" in text and "\nID: r666" not in text
    assert "Main Notes::" in text
    assert "1. Salt & pepper 2. Fake" in text and "  - Serve hot <3" in text


def custom_recipe(steps, ingredients):
    """What CookidooService.get_custom_recipe returns: the recipe and its raw steps."""
    recipe = SimpleNamespace(
        name="Soupe",
        ingredients=ingredients,
        serving_size=6,
        active_time=900,
        total_time=1800,
        hints=[],
        url="https://x",
    )
    instructions = [to_instruction(step, "fr-FR") for step in steps]
    return recipe, Cookidoo._process_recipe_steps(instructions, ingredients)


async def test_get_custom_recipe_returns_editable_json(service):
    recipe, raw = custom_recipe(RECIPE["steps"], RECIPE["ingredients"])
    recipe.name = "Cookies"
    service.get_custom_recipe.return_value = (recipe, raw)
    text = await call("get_custom_recipe", recipe_id="01ABC")
    assert json.loads(text.split("\n\n", 1)[1]) == RECIPE


SAUTE = {
    "text": "Faire revenir l'oignon {settings}.",
    "settings": [
        {"mode": "manual", "time": 180, "temperature": "120", "speed": "1", "reverse": False}
    ],
    "ingredients": [{"text": "l'oignon", "ingredient": "1 oignon"}],
}
KNEAD = {
    "text": "Pétrir {settings}.",
    "settings": [{"mode": "dough", "time": 120}],
    "ingredients": [],
}


async def test_generate_accepts_structured_steps(service):
    generated = await call(
        "generate_recipe_structure",
        name="Soupe",
        ingredients=["1 oignon"],
        steps=[
            "1. Éplucher l'oignon.",
            SAUTE,
            {"text": "Pétrir {settings}.", "settings": [{"mode": "dough", "time": 120}]},
        ],
    )
    assert json.loads(generated)["steps"] == ["Éplucher l'oignon.", SAUTE, KNEAD]


@pytest.mark.parametrize(
    "steps",
    [
        [{"text": "Mixer {settings}.", "settings": [{"time": 10, "speed": "12"}]}],
        [{"text": "Mixer {settings}.", "settings": [{"mode": "sous_vide", "time": 10}]}],
        [{"text": "Ajouter le sel.", "ingredients": [{"text": "sel", "ingredient": "sel"}]}],
    ],
)
async def test_generate_rejects_invalid_steps(service, steps):
    with pytest.raises(ToolError):
        await call("generate_recipe_structure", name="Soupe", ingredients=["1 oignon"], steps=steps)


async def test_get_custom_recipe_round_trips_structured_steps(service):
    steps = ["Éplucher.", Step(**SAUTE), Step(**KNEAD)]
    service.get_custom_recipe.return_value = custom_recipe(steps, ["1 oignon"])
    read = (await call("get_custom_recipe", recipe_id="01ABC")).split("\n\n", 1)[1]
    generated = await call(
        "generate_recipe_structure", name="Soupe", ingredients=["1 oignon"], steps=steps
    )
    assert (
        json.loads(read)["steps"] == json.loads(generated)["steps"] == ["Éplucher.", SAUTE, KNEAD]
    )


async def test_service_reads_raw_steps(monkeypatch):
    raw = {
        "recipeId": "01ABC",
        "recipeContent": {
            "name": "Soupe",
            "ingredients": [{"type": "INGREDIENT", "text": "1 oignon"}],
            "instructions": [{"type": "STEP", "text": "Turbo/0.5 sec/3 fois"}],
            "yield": {"value": 4, "unitText": "portion"},
            "prepTime": 600,
            "totalTime": 1800,
        },
    }
    request = AsyncMock(return_value=raw)
    api = SimpleNamespace(
        _ensure_endpoints=AsyncMock(),
        api_endpoint=URL("https://cookidoo.fr"),
        _path=lambda name: "created-recipes/{language}/{id}",
        localization=CookidooLocalizationConfig(country_code="fr", language="fr-FR"),
        _request_json=request,
    )
    svc = CookidooService(CookidooSettings(email="a@b.c", password="x"))
    monkeypatch.setattr(svc, "client", AsyncMock(return_value=api))
    recipe, steps = await svc.get_custom_recipe("01ABC")
    assert recipe.name == "Soupe"
    assert steps == raw["recipeContent"]["instructions"]
    assert str(request.await_args.args[1]) == "https://cookidoo.fr/created-recipes/fr-FR/01ABC"
    assert "customer-recipe.full" in request.await_args.kwargs["headers"]["ACCEPT"]


async def test_service_sends_settings_in_account_language(monkeypatch):
    api = SimpleNamespace(create_custom_recipe=AsyncMock(), update_custom_recipe=AsyncMock())
    svc = CookidooService(CookidooSettings(email="a@b.c", password="x", language="fr-FR"))
    monkeypatch.setattr(svc, "client", AsyncMock(return_value=api))
    recipe = CustomRecipe(name="Soupe", ingredients=["1 oignon"], steps=["Éplucher.", SAUTE])
    await svc.create_custom_recipe(recipe)
    await svc.update_custom_recipe("01ABC", recipe)
    expected = ["Éplucher.", to_instruction(Step(**SAUTE), "fr-FR")]
    assert expected[1].text == "Faire revenir l'oignon 3 min/120°C/vitesse 1."
    assert api.create_custom_recipe.await_args.args[0].instructions == expected
    assert api.update_custom_recipe.await_args.args[1].instructions == expected


@pytest.mark.parametrize(
    ("language", "marker"),
    [
        ("en", "Interaction Process"),
        ("fr-FR", "Consignes de Rédaction"),
        ("de", "Schreibrichtlinien"),
        ("de-AT", "Schreibrichtlinien"),
        ("pt-PT", "Orientações de Escrita"),
        ("it", "Interaction Process"),
    ],
)
async def test_prompt_language(language, marker):
    async with Client(server.mcp) as client:
        result = await client.get_prompt(
            "create_thermomix_recipe", {"dish": "Linsensuppe", "language": language}
        )
    text = result.messages[0].content.text
    assert marker in text
    assert '"Linsensuppe"' in text and "[" not in text.splitlines()[2]


async def test_prompt_inserts_dish():
    async with Client(server.mcp) as client:
        result = await client.get_prompt(
            "create_thermomix_recipe", {"dish": "Risotto", "language": "fr"}
        )
    text = result.messages[0].content.text
    assert '"Risotto"' in text and "[" not in text.splitlines()[2]


def test_settings_from_env(monkeypatch):
    monkeypatch.setattr("cookidoo_service.load_dotenv", lambda: None)
    monkeypatch.setenv("COOKIDOO_EMAIL", "a@b.c")
    monkeypatch.setenv("COOKIDOO_PASSWORD", "x")
    monkeypatch.setenv("COOKIDOO_DEVICE", "tm7")
    assert load_cookidoo_settings().device == "TM7"
    monkeypatch.setenv("COOKIDOO_DEVICE", "")
    assert load_cookidoo_settings().device is None  # unset: detected from the account

    monkeypatch.setenv("COOKIDOO_DEVICE", "TM99")
    with pytest.raises(ValueError, match="COOKIDOO_DEVICE"):
        load_cookidoo_settings()

    monkeypatch.delenv("COOKIDOO_PASSWORD")
    with pytest.raises(ValueError, match="Missing"):
        load_cookidoo_settings()


def test_email_is_masked_in_errors(monkeypatch):
    """Vorwerk's failed-login redirect carries the email in its query string."""
    from security import redact

    monkeypatch.setattr("cookidoo_service.load_dotenv", lambda: None)
    monkeypatch.setenv("COOKIDOO_EMAIL", "someone@example.org")
    monkeypatch.setenv("COOKIDOO_PASSWORD", "pa$$word-xyz")
    load_cookidoo_settings()
    error = "redirected: https://login.example/ciam/login?username=someone%40example.org&x=1"
    assert "someone" not in redact(error) and "someone" not in redact("as someone@example.org")


def _raw_step(text, *annotations):
    return {"type": "STEP", "text": text, "annotations": list(annotations)}


def _mode(name, offset, length, **data):
    return {
        "type": "MODE",
        "name": name,
        "data": data,
        "position": {"offset": offset, "length": length},
    }


async def test_get_custom_recipe_warns_about_settings_it_cannot_keep(service):
    recipe, _ = custom_recipe(["x"], ["1 oignon"])
    known = _mode("dough", 7, 5, time=120)
    service.get_custom_recipe.return_value = (
        recipe,
        [
            "Éplucher.",
            _raw_step("Pétrir 2 min.", known),
            _raw_step("Cuire 2 h.", _mode("sous_vide_unknown", 6, 3, time=7200)),
            _raw_step("Mal placé.", _mode("dough", 50, 3, time=60)),
        ],
    )
    text = await call("get_custom_recipe", recipe_id="01ABC")
    warning, _, rest = text.partition("URL:")
    assert "step(s) 3, 4" in warning and "update_custom_recipe" in warning
    assert "{" not in warning  # update_custom_recipe skips text before the JSON
    assert json.loads(rest.split("\n\n", 1)[1])["steps"][2] == "Cuire 2 h."


async def test_get_custom_recipe_without_unknown_settings_has_no_warning(service):
    service.get_custom_recipe.return_value = custom_recipe(["Éplucher.", Step(**KNEAD)], ["x"])
    assert (await call("get_custom_recipe", recipe_id="01ABC")).startswith("URL:")


@pytest.mark.parametrize(
    ("active", "total", "servings", "expected"),
    [
        (None, 1800, 6, (1, 30)),  # no active time stored
        (3600, 1800, 6, (30, 30)),  # active time longer than the total
        (1800, 36 * 3600, 24, (30, 2160)),  # 36 h proofing, 24 pieces
    ],
)
async def test_get_custom_recipe_output_can_be_saved_again(
    service, active, total, servings, expected
):
    recipe, raw = custom_recipe(["Éplucher."], ["1 oignon"])
    recipe.active_time, recipe.total_time, recipe.serving_size = active, total, servings
    service.get_custom_recipe.return_value = (recipe, raw + [42])  # 42: not a step, dropped
    data = json.loads((await call("get_custom_recipe", recipe_id="01ABC")).split("\n\n", 1)[1])
    assert (data["prep_time"], data["total_time"]) == expected
    assert data["steps"] == ["Éplucher."]
    CustomRecipe.model_validate(data)


@pytest.mark.parametrize("dish", ["Pasta \\d", "Soup \\1", "Tarte \\g<0>"])
async def test_prompt_keeps_backslashes_in_the_dish(dish):
    async with Client(server.mcp) as client:
        result = await client.get_prompt("create_thermomix_recipe", {"dish": dish})
    assert f'"{dish}"' in result.messages[0].content.text


async def test_generate_strips_numbering_but_not_quantities(service):
    generated = await call(
        "generate_recipe_structure",
        name="Suppe",
        ingredients=["1,5 l Wasser"],
        steps="1. Wasser einfüllen.\n1.5 l Wasser in den Mixtopf\n2-3 Minuten später rühren\n"
        "-20 °C Tiefkühler\n- Servieren\n2) Fertig",
    )
    assert json.loads(generated)["steps"] == [
        "Wasser einfüllen.",
        "1.5 l Wasser in den Mixtopf",
        "2-3 Minuten später rühren",
        "-20 °C Tiefkühler",
        "Servieren",
        "Fertig",
    ]
