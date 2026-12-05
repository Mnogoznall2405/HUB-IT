import type { BunPlugin } from "bun"
import fs from "node:fs"
import path from "node:path"

const upstreamRoot = process.argv[2]
const outputDirectory = process.argv[3]
if (!upstreamRoot || !outputDirectory) {
  throw new Error("usage: bun build-pipe-shim.ts <upstream-root> <output-directory>")
}

const normalizedUpstreamRoot = fs.realpathSync(path.resolve(upstreamRoot))

const wsReexportPlugin: BunPlugin = {
  name: "ws-named-reexports",
  setup(build) {
    build.onLoad({ filter: /platform-node-shared[/\\]dist[/\\]NodeWS\.js$/ }, () => ({
      contents: 'export { createWebSocketStream, extension, Receiver, Sender, subprotocol, WebSocket, WebSocketServer } from "ws"',
      loader: "js",
    }))
  },
}

const result = await Bun.build({
  entrypoints: [
    path.join(normalizedUpstreamRoot, "packages", "server", "src", "pipe-shim.ts"),
    path.join(normalizedUpstreamRoot, "packages", "core", "src", "image", "photon-worker.ts"),
  ],
  outdir: outputDirectory,
  naming: { entry: "[name].[ext]" },
  target: "bun",
  format: "esm",
  minify: true,
  plugins: [wsReexportPlugin],
})
if (!result.success) throw new Error(result.logs.map(String).join("\n"))

const escapedUpstreamRoot = normalizedUpstreamRoot.replace(/\\/g, "\\\\")
const forwardSlashUpstreamRoot = normalizedUpstreamRoot.replace(/\\/g, "/")
const unavailableBuildRoot = "<unavailable-opencode-build-root>"
for (const output of result.outputs) {
  if (!output.path.endsWith(".js")) continue
  let contents = await output.text()
  for (const buildPath of new Set([escapedUpstreamRoot, forwardSlashUpstreamRoot, normalizedUpstreamRoot])) {
    contents = contents.split(buildPath).join(unavailableBuildRoot)
  }
  await Bun.write(output.path, contents)
}
console.log("built", result.outputs.map((output) => output.path))
