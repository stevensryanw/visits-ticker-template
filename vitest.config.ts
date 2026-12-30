import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: { bindings: { CF_API_TOKEN: "test-token", DEVICE_KEY: "test-key", TIME_ZONE: "UTC" } },
    }),
  ],
});
