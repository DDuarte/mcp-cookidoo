# Contributing

Read [SECURITY.md](SECURITY.md) first: this server holds a Cookidoo password. **Never paste
credentials, tokens, cookies or unredacted logs into an issue or pull request.**

## Setup and checks

Requires Node.js 22.19+. In `worker/`:

```bash
npm ci
npm run check     # types
npm test
```

CI runs both, plus npm audit, gitleaks, CodeQL and dependency review. The tests never contact
Cookidoo: they use a pretend one, and the sign-in runs in the real Workers runtime. Test data must
not contain real names, e-mail addresses or IDs.

## Changes

- A new or changed tool: its description and schema go in `src/generated.json`, what it does in
  `src/tools.ts`, a test in `test/tools.test.ts`, and a row in the README's table. Tools that delete
  everything at once need `confirm=true`.
- Code from other projects: only under a compatible license, credited in a file header and in
  [NOTICE](NOTICE). Nothing from GPL-licensed projects.
- Update `CHANGELOG.md` under `## [Unreleased]`.
