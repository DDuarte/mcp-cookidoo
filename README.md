# Cookidoo MCP Server

An MCP (Model Context Protocol) server for the Thermomix Cookidoo platform. It runs on your own
Cloudflare account as a Worker, so it works in Claude on the web, on the phone and on the desktop.

> **Disclaimer:** This is an unofficial project. The developers are not affiliated with,
> endorsed by, or connected to Cookidoo, Vorwerk, Thermomix, or any of their subsidiaries or
> trademarks. It uses Cookidoo's private web API with your own account: that may conflict with
> Cookidoo's terms of use, and it can break whenever Cookidoo changes its site. Use it at your own
> risk.

## Features

- **Recipe Search**: Find recipes by keywords and/or ingredients, with a maximum total time
- **Recipe Details**: Fetch ingredients, steps and times of any Cookidoo recipe
- **Custom Recipes**: List, read, create, update and delete the recipes on your own account
- **Shopping List**: Add recipes and items, tick them off, rename, remove or clear
- **Meal Plan**: See the week, plan recipes on a day or remove them
- **Collections**: List, follow and create collections, add and remove their recipes
- **Account**: Subscription and linked Thermomix devices
- **Guided Cooking**: Steps can carry Thermomix settings (time, temperature, speed, reverse), preset on the machine
- **Guided Prompt**: `create_thermomix_recipe` walks the assistant through writing a proper Thermomix recipe (EN / FR / DE / PT)

## Setup

See [worker/README.md](worker/README.md): deploy it with Cloudflare's `cf` command, set three
secrets, and add its address to Claude as a custom connector. The free plan is enough to start.

## Available Tools

Type: **read** = read-only; **write** = changes the account; **destructive** = deletes or
overwrites data. Tools marked † refuse to run unless called with `confirm=true`, as a second
safety layer on top of your client's approval prompt.

| Tool | Type | Description |
| --- | --- | --- |
| **Recipes** | | |
| `search_recipes` | read | Search recipes by query, ingredients and max total time |
| `get_recipe_details` | read | Get ingredients, steps and times of a recipe by ID |
| **Custom recipes** | | |
| `list_custom_recipes` | read | List the custom recipes on your account |
| `get_custom_recipe` | read | Get a custom recipe as editable JSON |
| `generate_recipe_structure` | read | Validate a new recipe for a Thermomix (TM5/TM6/TM7) and return its JSON |
| `upload_custom_recipe` | write | Create a custom recipe from that JSON, for a Thermomix |
| `update_custom_recipe` | destructive | Replace an existing custom recipe with that JSON |
| `copy_recipe_to_custom` | write | Copy a catalogue recipe into a new custom recipe, to adapt it |
| `delete_custom_recipe` † | destructive | Permanently delete a custom recipe |
| **Shopping list** | | |
| `get_shopping_list` | read | Recipes, ingredients and hand-added items, with ticked state and IDs |
| `add_recipes_to_shopping_list` | write | Add the ingredients of catalogue and/or custom recipes |
| `remove_recipes_from_shopping_list` | destructive | Remove recipes and their ingredients |
| `add_shopping_list_items` | write | Add items by hand ("milk", "2 lemons") |
| `edit_shopping_list_items` | destructive | Rename items added by hand |
| `mark_shopping_list_items` | write | Tick items off, or put them back |
| `remove_shopping_list_items` | destructive | Delete items added by hand |
| `clear_shopping_list` † | destructive | Empty the whole shopping list |
| **Meal plan** | | |
| `get_meal_plan_week` | read | The planned recipes of the 7 days starting at a day |
| `add_to_meal_plan` | write | Plan catalogue and/or custom recipes on a day |
| `move_in_meal_plan` | destructive | Move a planned recipe to another day (rolled back on failure) |
| `remove_from_meal_plan` | destructive | Remove recipes from a day (the recipes are kept) |
| **Collections** | | |
| `list_collections` | read | Your own and followed collections with their recipes (paginated) |
| `follow_collection` / `unfollow_collection` | write / destructive | Follow or unfollow a Cookidoo collection |
| `create_collection` | write | Create a custom collection |
| `delete_collection` † | destructive | Delete a custom collection (its recipes are kept) |
| `add_to_collection` / `remove_from_collection` | write / destructive | Add or remove recipes in a custom collection |
| **Thermomix** | | |
| `get_thermomix_modes` | read | Settings and modes a device supports, with limits and examples |
| **Account** | | |
| `connect_to_cookidoo` | read | Check the configuration / force a fresh login (optional, tools log in automatically) |
| `get_account_info` | read | User, Cookidoo site, subscription and devices |
| `list_devices` | read | Thermomix devices linked to the account |

## Recipe steps

A step is either plain text, or an object with Thermomix settings preset in guided cooking
and/or ingredient links. The text holds one `{settings}` placeholder per setting, replaced
by the setting written out in the account's language (`COOKIDOO_LANGUAGE`): French,
English, German and European Portuguese are supported, other languages are written in English. The settings preset
on the Thermomix are the same in every language.

```json
{
  "text": "Add the onion and the olive oil, then sauté {settings}.",
  "settings": [{"time": 180, "temperature": "120", "speed": "1", "reverse": true}],
  "ingredients": [{"text": "the onion", "ingredient": "1 onion, halved"}]
}
```

A setting's `mode` selects its fields. The limits are those of the Cookidoo recipe editor
(snapshot of cookidoo.de, 2026-10-20), and they depend on the Thermomix the recipe is for:

| `mode` | Devices | Fields and limits | Written as (fr) | Written as (de) |
| --- | --- | --- | --- | --- |
| `manual` (default) | TM5, TM6, TM7 | `time` (1 s – 99 min), `temperature` (optional: `"37"`…`"95"` by 5, `"98"`, `"100"`…`"120"` by 5, or `"varoma"` on the TM6 only), `speed` (at most `"6"` with a temperature), `reverse` | `3 min/120°C/vitesse 1` | `3 Min./120°C/Stufe 1` |
| `dough` | TM6, TM7 | `time` (up to 20 min) | `Pétrin/2 min` | `Teig kneten/2 Min.` |
| `browning` | TM7 | `time` (up to 30 min), `temperature` (`"140"`…`"160"` by 5), `power` (`gentle`, `intense`) | `Rissolage/5 min/160°C/intense` | `Anbraten/5 Min./160°C/Intensiv` |
| `steaming` | TM7 | `time` (up to 99 min), `speed` (up to `"5"`), `reverse`, `accessory` (`varoma`, `simmering_basket`, `varoma_and_simmering_basket`) | `Cuisson vapeur/20 min/Varoma/vitesse 1` | `Dampfgaren/20 Min./im Varoma/Stufe 1` |
| `turbo` | TM6, TM7 | `time` (0.5, 1 or 2 s), `pulses` (1 to 9, TM7 only) | `Turbo/0.5 sec/3 fois` | `Turbo/0.5 Sek./3x` |
| `rice_cooker` | TM6, TM7 | none | `Rice cooker` | `Reis kochen` |
| `warm_up` | TM6, TM7 | `temperature` (`"37"`…`"90"`), `speed` (`"soft"`, `"1"`, `"2"`; no time: Cookidoo drops it) | `Réchauffage/65°C/vitesse 2` | `Erwärmen/65°C/Stufe 2` |
| `blend` | TM6, TM7 | `time` (10 s – 5 min), `speed` (`"6"`…`"8"`) | `Mixage/1 min/vitesse 8` | `Pürieren/1 Min./Stufe 8` |

`speed` is `"soft"` (stirring speed, `Sanftrührstufe`) or `"0.5"` to `"10"` by halves
(written `Stufe 0,5` in German). Cookidoo has no other mode for custom recipes (sous-vide,
slow cooking, fermentation… only exist in catalogue recipes).

**Target device.** `generate_recipe_structure`, `upload_custom_recipe` and
`update_custom_recipe` take an optional `device` (`TM5`, `TM6`, `TM7`) and refuse settings that
device does not support, naming the allowed values. Without it: for an update, the recipe's
own devices; then `COOKIDOO_DEVICE`; then the devices linked to the account (TM6 rules if a
TM6 is among them, as TM6-valid steps also run on a TM7); then TM6. Times off the editor's
grid (10 s steps up to 5 min, 30 s up to 20 min, then whole minutes) only give a warning.
Which modes exist and which are TM7-only is read from the Cookidoo recipe editor of your
account (cached for an hour), with the built-in snapshot as fallback; the tool output says
which was used. Recipes already on Cookidoo are always readable, whatever their values, and
are only checked when saved again.

Modes are written with their name, so the text should not repeat it ("then start
{settings}" rather than "knead {settings}").

`ingredients` links words of the step text (their first occurrence) to a line of the
ingredient list. Invalid settings and links are rejected. `get_custom_recipe` returns steps
in the same format, so a recipe keeps its settings and links when edited.

## Security

The Worker holds your Cookidoo password, and whoever signs in with its owner password can use your
account. Recipe content is untrusted input to the model, so keep Claude's approval prompt on for
tools that write. See [SECURITY.md](SECURITY.md).

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Credits

- [herp75/mcp-cookidoo](https://github.com/herp75/mcp-cookidoo): the Python server that this
  Worker is a port of.
- [alexandrepa/mcp-cookidoo](https://github.com/alexandrepa/mcp-cookidoo) by Alexandre
  Patelli: the original server, which that one extends.
- [tobilektri/mcp-cookidoo](https://github.com/tobilektri/mcp-cookidoo) (MIT): German
  Thermomix notation, mode limits per device, the editor-page parser.
- [vitaliemiron/cookidoo-mcp](https://github.com/vitaliemiron/cookidoo-mcp) (Apache-2.0):
  the meal-plan move; see [NOTICE](NOTICE).
- [danielkliem/mcp-cookidoo](https://github.com/danielkliem/mcp-cookidoo) and
  [sisques-labs/cookidoo-mcp](https://github.com/sisques-labs/cookidoo-mcp): feature
  inspiration only, no code copied.
- [cookidoo-api](https://github.com/miaucl/cookidoo-api) by miaucl: the Python client whose
  login and request formats are ported here.
- Everyone who opened pull requests on the original repository: their ideas (search, recipe
  editing, Docker/STDIO support) shaped it.

## License

MIT, see [LICENSE](LICENSE) and [NOTICE](NOTICE).
