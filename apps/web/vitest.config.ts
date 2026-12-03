import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

try {
  process.loadEnvFile(new URL("../../.env", import.meta.url));
} catch {
  // no root .env (e.g. in containers, where compose provides the environment)
}

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)) } },
  test: {
    environment: "node",
    include: ["**/*.test.ts", "**/*.test.tsx"],
    exclude: ["node_modules/**", ".next/**"],
    globalSetup: ["./test/dbSetup.ts"],
    fileParallelism: false,
    // The disk guard measures the host's disk: off in tests unless a test turns it on (spending.test.ts).
    env: { MIN_FREE_DISK_GB: "0" },
  },
});
