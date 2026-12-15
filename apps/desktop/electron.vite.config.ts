// The three builds of the desktop app: main (with the Host entry as a second input), preload, renderer.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";
import type { Plugin } from "vite";

/**
 * Rewrites the production `<meta>` CSP for the Vite dev server without emitting duplicate directives (P2-1).
 * React Fast Refresh requires `'unsafe-inline'` for its inline preamble script in dev only.
 */
export function transformDevCsp(html: string): string {
  return html
    .replace("script-src 'self';", "script-src 'self' 'unsafe-inline' sokami://app;")
    .replace("style-src 'self' 'unsafe-inline';", "style-src 'self' 'unsafe-inline' sokami://app;")
    .replace("img-src 'self' data:;", "img-src 'self' data: sokami://app; connect-src 'self' sokami://app;")
    .replace("font-src 'self';", "font-src 'self' sokami://app;");
}

function devContentSecurityPolicy(): Plugin {
  return {
    name: "sokami:dev-csp",
    apply: "serve",
    transformIndexHtml: transformDevCsp,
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
      __SOKAMI_UPDATE_PUBLIC_KEY__: JSON.stringify(process.env.SOKAMI_UPDATE_PUBLIC_KEY ?? ""),
      __SOKAMI_UPDATE_REQUIRE_AUTHENTICODE__: JSON.stringify(process.env.SOKAMI_UPDATE_REQUIRE_AUTHENTICODE ?? ""),
      __SOKAMI_UPDATE_PUBLISHER_THUMBPRINTS__: JSON.stringify(process.env.SOKAMI_UPDATE_PUBLISHER_THUMBPRINTS ?? ""),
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
          "plugin-compiler": resolve(import.meta.dirname, "../../plugins/host/plugin-manager/src/compiler-process.ts"),
          "file-index-worker": resolve(import.meta.dirname, "../../plugins/host/workspace/src/file-index-worker.ts"),
          "changes-diff-worker": resolve(import.meta.dirname, "../../plugins/host/changes/src/changes-diff-worker.ts"),
          // Companion Windows zero-UAC ACL restricted-token runner invoked by `@sokami/host-sandbox`.
          "win-acl-runner": resolve(import.meta.dirname, "../../plugins/host/sandbox/src/win-acl-runner.ts"),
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
    // Keep Shiki grammars as lazy ES modules in the Diff worker.
    worker: { format: "es" },
    build: {
      minify: true,
      // Never inline font files (e.g. KaTeX_Size3-Regular.woff2) as `data:` URIs so production keeps strict `font-src 'self'`.
      assetsInlineLimit: (filePath) => (/\.(?:woff2?|ttf|otf|eot)(?:\?.*)?$/iu.test(filePath) ? false : undefined),
      rollupOptions: {
        input: { index: resolve(import.meta.dirname, "src/renderer/index.html") },
        output: {
          manualChunks(id) {
            const normalized = id.replaceAll("\\", "/");
            if (!normalized.includes("/node_modules/")) return undefined;
            if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(normalized)) return "vendor-react";
            if (/\/node_modules\/(?:@base-ui|@shadcn|cmdk)\//.test(normalized)) return "vendor-base-ui";
            if (/\/node_modules\/(?:@codemirror|@lezer)\//.test(normalized)) return "vendor-codemirror";
            if (
              /\/node_modules\/(?:streamdown|@streamdown|remark-|rehype-|unified|mdast-|hast-|micromark)/.test(
                normalized,
              )
            ) {
              return "vendor-markdown";
            }
            if (/\/node_modules\/katex\//.test(normalized)) return "vendor-katex";
            if (/\/node_modules\/(?:recharts|victory-vendor)\//.test(normalized)) return "vendor-recharts";
            if (/\/node_modules\/@tanstack\//.test(normalized)) return "vendor-tanstack";
            if (/\/node_modules\/@xterm\//.test(normalized)) return "vendor-xterm";
            if (/\/node_modules\/@json-render\//.test(normalized)) return "vendor-json-render";
            return undefined;
          },
        },
      },
    },
    plugins: [react(), tailwindcss(), devContentSecurityPolicy(), devLicensesMiddleware()],
  },
});
