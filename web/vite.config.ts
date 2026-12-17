import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// The engine in ../src is shared with the CLIs. Two Node built-ins appear in it:
// - node:crypto, for the SHA-256 state hash  -> a browser version of createHash
// - node:fs, only inside the file-reading/writing helpers, which the web app never calls
export default defineConfig(({ mode }) => ({
  base: "./",
  plugins: mode === "single" ? [react(), viteSingleFile()] : [react()],
  resolve: {
    alias: {
      "node:crypto": here("./src/shims/crypto.ts"),
      "node:fs": here("./src/shims/fs.ts"),
    },
  },
  // Inline (empty) PostCSS config, so Vite doesn't pick up a postcss.config.* from a parent folder.
  css: { postcss: {} },
  server: { fs: { allow: [".."] } },
}));
