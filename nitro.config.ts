import { defineConfig } from "nitro";

export default defineConfig({
  serverDir: "./server",
  preset: "node-server",
  // Discord catches this optional native import and falls back without it.
  rollupConfig: { external: ["zlib-sync"] },
});
