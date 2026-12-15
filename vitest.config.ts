import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(() => ({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          ROOT_API_KEY: "test-root-key",
          ADMIN_INITIAL_PASSWORD: "test-admin-password-long-enough",
        },
      },
    })),
  ],
});
