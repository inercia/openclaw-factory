import { build } from "esbuild";
import { transform } from "@solidjs/compiler";
import { readFile, mkdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";

const result = await build({
  entryPoints: { index: "browser/index.ts" },
  outdir: "dist/control-ui/build",
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  write: false,
  metafile: true,
  chunkNames: "chunk-[hash]",
  legalComments: "none",
  plugins: [{
    name: "factory-solid",
    setup(builder) {
      builder.onLoad({ filter: /\.tsx$/ }, async ({ path: filename }) => ({
        contents: transform(await readFile(filename, "utf8"), {
          filename, generate: "dom", dev: false,
        }).code.replaceAll("/** @jsxImportSource @solidjs/web */", ""),
        loader: "ts",
      }));
    },
  }],
});
const outputHasGraphInput = (output) => Object.keys(output.inputs).some((input) =>
  input.startsWith("node_modules/cytoscape/") ||
  input.startsWith("node_modules/cytoscape-dagre/") ||
  input.startsWith("node_modules/@dagrejs/")
);
const graphOutputs = Object.entries(result.metafile.outputs).filter(([, output]) =>
  outputHasGraphInput(output)
);
const eagerGraphOutput = graphOutputs.find(([file]) => file.endsWith("/index.js"));
if (graphOutputs.length === 0 || eagerGraphOutput) {
  throw new Error("Graph dependencies must bundle only into a lazy UI chunk.");
}
const HANDLEBARS_BROWSER_CHUNK_LIMIT = 400 * 1024;
const handlebarsChunkBytes = Object.entries(result.metafile.outputs)
  .filter(([, output]) => Object.keys(output.inputs).some((input) =>
    input.startsWith("node_modules/handlebars/")
  ))
  .reduce((sum, [, output]) => sum + output.bytes, 0);
if (handlebarsChunkBytes > HANDLEBARS_BROWSER_CHUNK_LIMIT) {
  throw new Error(
    `Handlebars parser browser chunks exceed ${HANDLEBARS_BROWSER_CHUNK_LIMIT} bytes ` +
    `(${handlebarsChunkBytes} bytes)`,
  );
}
const files = result.outputFiles.map(file => ({
  name: path.basename(file.path), contents: file.contents,
})).sort((a, b) => a.name.localeCompare(b.name));
if (files.length > 128 || files.some(file => file.contents.length > 4 * 1024 * 1024)
  || files.reduce((sum, file) => sum + file.contents.length, 0) > 8 * 1024 * 1024) {
  throw new Error("Native UI exceeds OpenClaw asset limits.");
}
const digest = createHash("sha256");
for (const file of files) {
  digest.update(file.name + "\0" + file.contents.length + "\0").update(file.contents);
}
// UI-only builds need the same clean-tree guarantee as full plugin builds.
await rm("dist/control-ui", { recursive: true, force: true });
const directory = "dist/control-ui/" + digest.digest("hex");
await mkdir(directory, { recursive: true, mode: 0o755 });
for (const file of files) await writeFile(directory + "/" + file.name, file.contents, { mode: 0o644 });
const manifest = JSON.parse(await readFile("openclaw.plugin.json", "utf8"));
manifest.controlUi = {
  entry: directory + "/index.js",
  styles: files.some((file) => file.name === "index.css") ? [directory + "/index.css"] : [],
};
await writeFile("openclaw.plugin.json", JSON.stringify(manifest, null, 2) + "\n");
console.log("Built native UI: " + directory + " (" + files.length + " assets)");
