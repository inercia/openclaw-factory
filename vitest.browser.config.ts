import { transform } from "@solidjs/compiler";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [{
    name: "tickets-solid",
    enforce: "pre",
    transform(source, id) {
      if (!id.endsWith(".tsx")) return;
      const code = transform(source, { filename: id, generate: "dom", dev: true }).code
        .replaceAll("/** @jsxImportSource @solidjs/web */", "");
      return { code, map: null };
    },
  }],
  resolve: { alias: [
    { find: /^solid-js$/, replacement: fileURLToPath(new URL("./node_modules/solid-js/dist/solid.js", import.meta.url)) },
    { find: /^@solidjs\/web$/, replacement: fileURLToPath(new URL("./node_modules/@solidjs/web/dist/web.js", import.meta.url)) },
  ] },
  test: {
    environment: "jsdom",
    css: { include: /\.css(?:\?|$)/ },
    include: ["browser/**/*.test.ts"],
    // Ported suites for subtrees this plugin does not mount: the Sessions board
    // and board automations have no Factory equivalent while the viewer is
    // read-only. The upstream files stay untouched for attribution; ob-k84 owns
    // their final disposition.
    exclude: [
      // Widgets are a Workboard surface this plugin does not register; their
      // fixtures encode the old workflow statuses. ob-k84 decides their fate.
      "browser/widgets/**/*.test.ts",
      // Ported suites that assert the retired Workboard workflow vocabulary and
      // its interaction matrix (Triage/Backlog/Todo/Scheduled/Ready/Running/
      // Review/Done). They encode semantics this plugin no longer has, so they
      // stay out until ob-k84 rewrites or retires them; the live paths are
      // covered by tickets-mount, adapter and transport tests.
      "browser/pages/workboard/view-actions.test.ts",
      "browser/pages/workboard/view-details.test.ts",
      "browser/pages/workboard/view-editors.test.ts",
      "browser/pages/workboard/view-filters.test.ts",
      "browser/pages/workboard/view-column-window.test.ts",
      "browser/lib/workboard/index.test.ts",
      "browser/lib/workboard/lifecycle.test.ts",
      // Ported suites that assert the session and dispatch affordances this
      // plugin removes from the drawer (start, stop, session summary, activity
      // feed). ob-k84 decides whether to rewrite them.
      "browser/pages/workboard/view-card-actions.test.ts",
      "browser/pages/workboard/workboard-page.test.ts",
    ],
    server: { deps: { inline: [/solid-js/, /@solidjs\//] } },
    setupFiles: ["./browser/test/platform.setup.ts", "./browser/test/host.setup.ts"],
    maxWorkers: 2,
    minWorkers: 1,
  },
});
