import { build } from "esbuild";
import { readFile, rm, writeFile } from "node:fs/promises";

// Generate the repair schema from its build source, preserving other settings.
// Keep schema suggestions identical to the effective runtime defaults.
const manifest = JSON.parse(await readFile("openclaw.plugin.json", "utf8"));
manifest.configSchema.properties.writes.properties.repairAssignees = {
  type: "boolean", default: false,
  description: "Register explicit guarded assignee repair actions. Requires writes.enabled and workspace write access; never runs automatically.",
};
manifest.configSchema.properties.prompts.properties.actions.default = JSON.parse(
  await readFile("src/shared/default-prompt-actions.json", "utf8"),
);
manifest.configSchema.properties.prompts.properties.actions.description =
  "Default contextual prompt actions. Omission uses Check status and Decompose; [] disables; a custom array replaces the defaults. Dashboard settings > Prompts can override this list per dashboard. Dispatch does not mutate the ticket; the selected agent may act as instructed.";
await writeFile("openclaw.plugin.json", `${JSON.stringify(manifest, null, 2)}\n`);

// dist is entirely generated. Starting from an empty destination prevents old
// entry points, source maps and automation bundles from entering the package.
await rm("dist", { recursive: true, force: true });

await build({
  entryPoints: ["index.ts"],
  outdir: "dist",
  outbase: ".",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  // The published runtime does not need a source map. Keeping production
  // sources out of the package also avoids an unreviewed, duplicate payload.
  sourcemap: false,
  external: ["openclaw", "openclaw/*", "pg"],
  logLevel: "info",
});

// The plugin-managed automation runs this from a scheduled agent.
// It is a standalone entry: no plugin API, only the shared scheduler modules and
// the local Gateway CLI.
await build({
  entryPoints: ["src/factory/scheduler/scheduler-automation-dispatch.ts"],
  outfile: "dist/scheduler/dispatch.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: false,
  external: ["openclaw", "openclaw/*", "pg"],
  logLevel: "info",
});
