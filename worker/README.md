# Cookidoo MCP on Cloudflare Workers

The same tools as the Python server, as a remote MCP server on your own Cloudflare account. It
works in Claude on the web, on the phone and on the desktop, without a computer that stays on.

It is written for one person: the Worker holds your Cookidoo login, and whoever signs in with the
owner password can use your account.

**Not included:** `upload_custom_recipe_image` (it reads a file from your computer) and the backup.

## Deploy

You need a free Cloudflare account and Node.js 22.19 or newer. The commands use
[`cf`](https://developers.cloudflare.com/cf/), Cloudflare's command-line tool. In this folder:

```bash
npm ci
npx cf auth login
npx cf deploy
```

The deploy prints the Worker's address, like `https://cookidoo-mcp.<name>.workers.dev`. Then set the
three secrets. Choose the type "secret text" when asked. The value is hidden as you type and stored encrypted:

```bash
npx cf workers secrets update COOKIDOO_EMAIL --worker cookidoo-mcp
npx cf workers secrets update COOKIDOO_PASSWORD --worker cookidoo-mcp
npx cf workers secrets update OWNER_PASSWORD --worker cookidoo-mcp
```

If the Cookidoo login is already in the `.env` file of the Python server, `node scripts/set_secrets.mjs`
copies it, instead of the first two commands.

`OWNER_PASSWORD` is a new password that you make up for this server, at least 16 characters. Let
your password manager generate it, and don't reuse the Cookidoo one: the sign-in page is on the
public internet. Until it is set, nobody can sign in.

In Claude, go to **Settings → Connectors → Add custom connector** and enter the address with `/mcp`
at the end. Claude opens the sign-in page: enter the owner password and choose **Allow**.

## Settings

In `cloudflare.config.ts`, under `env`, written as `NAME: bindings.text("value")`. Deploy again after a change.

| Variable | Set to | Description |
| --- | --- | --- |
| `COOKIDOO_COUNTRY`, `COOKIDOO_LANGUAGE` | `pt`, `pt-PT` | Your Cookidoo site, and the language of the guided-cooking settings |
| `COOKIDOO_DEVICE` | — | `TM5`, `TM6` or `TM7`. Unset: from the devices linked to the account |
| `TIME_ZONE` | `Europe/Lisbon` | Decides what "today" is for the meal plan |
| `ALLOWED_CLIENT_HOSTS` | `claude.ai,claude.com` | Sites that may receive access. Apps on your own computer are always allowed |

## Security

- **Access:** every call to `/mcp` needs a token from the sign-in page. The page shows which app
  asks and where access is sent. Only sites in `ALLOWED_CLIENT_HOSTS` can ask.
- **Guessing:** 5 attempts a minute per address, and Cloudflare counts them per location, so this
  slows guessing down but doesn't stop it. The length of the password is what protects you.
- **Signing everyone out:** set a new `OWNER_PASSWORD`. Existing sign-ins stop working at once.
- **Stored in Workers KV:** the Cookidoo login tokens and hashes of the tokens given to Claude. The
  passwords are only in the Worker's secrets. Anyone with access to your Cloudflare account can read
  the KV data and change the Worker, so protect that account with two-factor authentication.

## Free plan

The free plan allows 10 ms of CPU and 50 outgoing requests per call. Measured locally, a normal call
needs about 3 ms, and the first one after a pause about 5 ms more. If Claude reports error 1102
("exceeded resource limits"), check the CPU time under **Metrics**; the paid plan removes the limit.
Asking for a number of `servings` takes up to three requests per recipe, so do that for at most
about 10 recipes at a time.

Cookidoo itself allows about 20 requests a minute. Saving a recipe takes about 8.

## Development

```bash
npm test          # with a pretend Cookidoo; the sign-in runs in the real Workers runtime
npm run check     # types
npm run dev       # local server; put the three secrets in .dev.vars (git-ignored)
```

`src/generated.json` (tool descriptions and schemas, prompts, sites) and `test/golden.json`
(reference results) are written by the Python server. After changing a tool or the Thermomix
notation there, run this in the repository's root and change `src/` until the tests pass:

```bash
uv run python worker/scripts/export_from_python.py
```
