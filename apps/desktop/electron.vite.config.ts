// The three builds of the desktop app: main (with the Host entry as a second input), preload, renderer.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";
import type { Plugin } from "vite";

/**
 * The dev server's page gets a relaxed policy: React Fast Refresh needs the inline preamble script that
 * `@vitejs/plugin-react` injects. Built pages keep the policy written in index.html.
 */
function devContentSecurityPolicy(): Plugin {
  return {
    name: "sokami:dev-csp",
    apply: "serve",
    transformIndexHtml: (html) =>
      html
        .replace("script-src 'self';", "script-src 'self' 'unsafe-inline' sokami://app;")
        .replace("style-src 'self' 'unsafe-inline';", "style-src 'self' 'unsafe-inline' sokami://app;")
        .replace(
          "img-src 'self' data:;",
          "img-src 'self' data: sokami://app; font-src 'self' sokami://app; connect-src 'self' sokami://app;",
        ),
  };
}

function devLicensesMiddleware(): Plugin {
  const builtLicenses = resolve(import.meta.dirname, "out/renderer/licenses.json");
  return {
    name: "sokami:dev-licenses",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use("/licenses.json", (_req, res, next) => {
        if (!existsSync(builtLicenses)) {
          next();
          return;
        }
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.end(readFileSync(builtLicenses));
      });
    },
  };
}

export default defineConfig({
  // Only packages listed in `dependencies` (native addons, WASM assets, platform binaries) and Electron/Node
  // built-ins stay external; internal packages and pure-JS libraries are bundled from source.
  main: {
    define: {
      __SOKAMI_UPDATE_FEED_URL__: JSON.stringify(process.env.SOKAMI_UPDATE_FEED_URL ?? ""),
      __SOKAMI_RELEASE_PAGE_URL__: JSON.stringify(process.env.SOKAMI_RELEASE_PAGE_URL ?? ""),
    },
    build: {
      rollupOptions: {
        external: [
          "@silvia-odwyer/photon-node",
          "@vscode/ripgrep",
          "koffi",
          "node-pty",
          "rolldown",
          "web-tree-sitter",
          "tree-sitter-bash",
          "tree-sitter-powershell",
        ],
        input: {
          index: resolve(import.meta.dirname, "src/main/index.ts"),
          // The Host entry is built next to the main process, which forks it as `host.js`.
          host: resolve(import.meta.dirname, "../host/src/main.ts"),
        },
      },
    },
  },
  preload: {
    build: {
      rollupOptions: {
        input: { index: resolve(import.meta.dirname, "src/preload/index.ts") },
        // A sandboxed preload cannot be an ES module and cannot require other files.
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    root: resolve(import.meta.dirname, "src/renderer"),
    build: { rollupOptions: { input: { index: resolve(import.meta.dirname, "src/renderer/index.html") } } },
    plugins: [react(), tailwindcss(), devContentSecurityPolicy(), devLicensesMiddleware()],
  },
});
