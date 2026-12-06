// RESTRICTED MCP SPAWNER — implementation fragment for pipe-shim.ts (patch 0002).
//
// STATUS: authored blind against upstream v2.4.2 sources (C:\Project\opencode-upstream),
// NOT yet compiled. Expect effect-API iteration on the two marked points. Everything
// security-critical (verification logic) is complete and must not be weakened.
//
// Insertion plan for pipe-shim.ts (the file patch 0001 creates):
//   1. Add the imports below to the existing import block.
//   2. Add the module-scope code after the config-validation helpers.
//   3. In the init handler, after `embeddedConfig` is computed, derive:
//        const pinnedSpawnCommands = pinnedLocalMcpCommands(supplied)
//      and build `restrictedSpawner` (needs the real spawner — see ITERATION POINT 1).
//   4. Extend the overrides array (see bottom of file).

import { Effect, Layer, PlatformError } from "effect"
import { ChildProcess } from "effect/process"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { Environment } from "@opencode/core/environment/index"
// ITERATION POINT 1 (compile-time): makeCrossSpawnSpawner is currently module-private in
// packages/util/src/cross-spawn-spawner.ts (line ~156). Patch 0002 must add `export` to it.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import { makeCrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"

// ---------------------------------------------------------------------------
// Pinned-command derivation: the allowlist IS the embedded stock configuration.
// Every type:local MCP server command becomes one pinned argv. Nothing else can
// ever spawn — shells included — which preserves the workerd-profile invariant
// for every consumer except the pinned document MCP.
// ---------------------------------------------------------------------------

type PinnedCommand = {
  /** argv exactly as declared, except argv[0] resolved to the sealed-runtime absolute path. */
  readonly argv: readonly string[]
  /** Display form for audit lines. */
  readonly display: string
}

function pinnedLocalMcpCommands(config: Record<string, unknown>, runtimeDir: string): PinnedCommand[] {
  const mcp = config.mcp as { servers?: Record<string, unknown> } | undefined
  const out: PinnedCommand[] = []
  for (const [name, server] of Object.entries(mcp?.servers ?? {})) {
    const s = server as { type?: string; command?: unknown }
    if (s?.type !== "local" || !Array.isArray(s.command) || s.command.length === 0) continue
    if (!s.command.every((x) => typeof x === "string" && x.length > 0 && !x.includes("\0"))) continue
    const argv = [...(s.command as string[])]
    // A bare executable name resolves against the sealed runtime's agent-tools directory;
    // absolute or relative-path forms are rejected outright (the stock configuration never uses them).
    const exe = argv[0]
    if (exe.includes("/") || exe.includes("\\")) continue
    argv[0] = path.win32.join(runtimeDir, "agent-tools", exe)
    out.push({ argv, display: `mcp-server(${name}): ${argv.join(" ")}` })
  }
  return out
}

// ---------------------------------------------------------------------------
// Verification: exact argv match (ordinal, case-sensitive on args; the exe path
// compare is ordinal-ignore-case because Windows), cwd containment inside the
// launch directory, no shell, StandardCommand only.
// ---------------------------------------------------------------------------

function verifySpawnCommand(
  command: ChildProcess.Command,
  pinned: readonly PinnedCommand[],
  launchCwd: string,
): Effect.Effect<ChildProcess.StandardCommand, PlatformError.PlatformError> {
  const denied = (reason: string) =>
    Effect.fail(
      PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "Environment",
        method: "spawn",
        description: "Spawn denied by the pipe-shim restricted MCP spawner: " + reason,
      }),
    )
  if (command._tag !== "StandardCommand") {
    return denied(`only plain commands are permitted (got ${command._tag})`)
  }
  const std = command as ChildProcess.StandardCommand
  if (std.options.shell) return denied("shell interpolation is not permitted")
  const match = pinned.find(
    (candidate) =>
      candidate.argv.length === 1 + std.args.length &&
      candidate.argv[0].toLowerCase() === std.command.toLowerCase() &&
      candidate.argv.slice(1).every((arg, index) => arg === std.args[index]),
  )
  if (!match) {
    return denied(`argv not on the pinned MCP allowlist: ${std.command} ${std.args.join(" ")}`)
  }
  const cwd = std.options.cwd
  if (cwd !== undefined) {
    const resolvedCwd = path.win32.resolve(cwd).toLowerCase()
    const root = path.win32.resolve(launchCwd).toLowerCase()
    if (resolvedCwd !== root && !resolvedCwd.startsWith(root + "\\")) {
      return denied(`cwd escapes the launch directory: ${cwd}`)
    }
  }
  stderrWrite("mcp-spawn allow: " + match.display + "\n")
  return Effect.succeed(std)
}

// ---------------------------------------------------------------------------
// ITERATION POINT 1 (continued): obtaining the real spawner service instance.
// Preferred: inside the init async boot, BEFORE ServerFetch.make, materialize:
//
//   const realSpawner = await Effect.runPromise(
//     makeCrossSpawnSpawner.pipe(
//       Effect.provideService(FileSystem.FileSystem, <NodeFileSystem service>),
//       Effect.provideService(Path.Path, <NodePath service>),
//     ),
//   )
//
// The service objects come from @effect/platform-node — check exact exports in
// node_modules after bun install (NodeFileSystem.layer / NodePath.layer; build
// with Layer.build + Effect.scoped — construction is stateless, per-spawn Scope
// is supplied by the MCP caller, so nothing leaks). makeCrossSpawnSpawner only
// uses fs.access(cwd) and path.resolve(cwd) plus teardown hooks.
//
// Then:
//
//   const restrictedSpawner = ChildProcessSpawner.make((command) =>
//     Effect.flatMap(verifySpawnCommand(command, pinnedSpawnCommands, process.cwd()), (verified) =>
//       realSpawner.spawn(verified),
//     ),
//   )
//
// NOTE the service type: the interface method is `spawn`; ChildProcessSpawner.make
// wraps exactly this shape (see environment/unavailable.ts for the same usage).
// runtimeDir for pinnedLocalMcpCommands: path.dirname(process.execPath) — bun.exe
// sits in the runtime root next to pipe-shim.js, so no import.meta trickery is needed.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Overrides wiring — replace the single CrossSpawnSpawner override with BOTH lines:
//
//   CrossSpawnSpawner.node.replace(EnvironmentUnavailable.layer),
//   Environment.node.replace(
//     Layer.succeed(
//       Environment.Service,
//       Environment.make(Environment.localID, { spawner: restrictedSpawner }, { path: path.posix }),
//     ),
//   ),
//
// Rationale: the raw ChildProcessSpawner service stays hard-fail for every other
// consumer (shell tool, PTY, exec-defaults file ops); ONLY the Environment service
// — which McpStdio.make uses — receives the restricted spawner. The driver shape
// `{ spawner }` (no overrides, no local:true) is byte-identical to the unavailable
// profile, so file semantics (lexical containment, no realpath, exec-defaults that
// fail to spawn sh) are preserved exactly.
//
// ITERATION POINT 2: confirm `Environment.node.replace` composes the same way as
// CrossSpawnSpawner.node.replace (both are makeLocationNode/makeGlobalNode nodes —
// read packages/util/src/effect/app-node.ts). Also confirm importing
// "@opencode/core/environment/index" does not create a circular-import problem in
// the bundle (pipe-shim.ts lives in packages/server/src; core is a dependency).
// If circular, import directly from "@opencode/core/environment/environment".
// ---------------------------------------------------------------------------
export {}
