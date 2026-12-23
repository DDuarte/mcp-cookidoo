import { bindings, defineConfig } from "cf/config";

// Secrets are not listed here; they are set with "cf workers secrets update" (see README.md):
// COOKIDOO_EMAIL, COOKIDOO_PASSWORD, OWNER_PASSWORD
export default defineConfig({
  worker: {
    name: "cookidoo-mcp",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-01",
    // global_fetch_strictly_public: needed to check the identity of the apps that connect
    compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
    observability: { enabled: true },
    env: {
      COOKIDOO_COUNTRY: bindings.text("pt"),
      COOKIDOO_LANGUAGE: bindings.text("pt-PT"),
      TIME_ZONE: bindings.text("Europe/Lisbon"),
      ALLOWED_CLIENT_HOSTS: bindings.text("claude.ai,claude.com"),
      // cf creates the namespace on the first deploy
      OAUTH_KV: bindings.kv({}),
      SIGN_IN_LIMIT: bindings.rateLimit({ namespace: "1001", simple: { limit: 5, period: 60 } }),
    },
  },
});
