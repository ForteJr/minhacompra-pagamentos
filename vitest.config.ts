import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: {
        configPath: "./wrangler.test.toml"
      }
    })
  ],
  test: {
    include: ["tests/integration/**/*.integration.test.ts"]
  }
});
