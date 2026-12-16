import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  resolve: {
    alias: {
      "@pallattu/flags": resolve(__dirname, "packages/core/src/index.ts"),
      "@pallattu/flags-web": resolve(__dirname, "packages/web/src/index.ts"),
      "@pallattu/flags-codegen": resolve(__dirname, "packages/cli/src/codegen.ts"),
    },
  },
});
