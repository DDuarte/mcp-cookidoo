# Security policy

## Reporting a vulnerability

Please **do not open a public issue**. Report vulnerabilities privately through GitHub: *Security*
tab → *Report a vulnerability*. Never paste your Cookidoo credentials, tokens or cookies into an
issue, advisory or log excerpt.

## Threat model in short

- **The Worker holds your Cookidoo password.** Cookidoo has no OAuth for third-party apps, so the
  server logs in with your real credentials. Use a unique password for Cookidoo.
- **It is on the public internet.** Every call to `/mcp` needs a token from the sign-in page, which
  asks for the owner password. How sign-in, guessing and signing everyone out work is described in
  [worker/README.md](worker/README.md#security).
- **Your Cloudflare account is part of the boundary.** Whoever controls it can read the stored
  Cookidoo login tokens and change the Worker. Protect it with two-factor authentication.
- **Recipe content is untrusted input.** Recipe names, steps, notes and collection names come from
  Cookidoo and from other users. A malicious recipe could try to instruct the model (prompt
  injection). Keep Claude's approval prompt on for tools that write.
- **Supply chain:** dependencies are locked, audited with npm audit and updated through Dependabot;
  GitHub Actions are pinned by commit SHA.
