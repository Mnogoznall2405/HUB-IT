const encoder = new TextEncoder()

const directory = "C:/HUB/OpenCodeMock"
const location = { directory }
const projectID = "hub-opencode-prototype"
const now = 1767225600000

const project = {
  id: projectID,
  canonical: directory,
  name: "HUB OpenCode prototype",
  time: { created: now, updated: now, active: now },
  sandboxes: [],
}

const provider = {
  id: "hub-mock",
  name: "HUB mock provider",
  activation: "enabled",
  package: "@hub/opencode-mock-provider",
}

const model = {
  id: "hub-mock/hub-mock-chat",
  modelID: "hub-mock-chat",
  providerID: "hub-mock",
  type: "chat",
  name: "HUB Mock Chat",
  capabilities: {
    tools: false,
    input: ["text"],
    output: ["text"],
    temperature: false,
  },
  variants: [],
  time: { released: now },
  cost: [],
  status: "active",
  enabled: true,
  limit: { context: 128000, output: 4096 },
}

const agent = {
  id: "build",
  name: "Build",
  description: "Mock primary agent. No model calls are made in this prototype.",
  mode: "primary",
  hidden: false,
  permissions: [],
  request: { settings: {}, headers: {}, body: {} },
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })

const envelope = (data: unknown) => json({ location, data })

const emptyEnvelope = () => envelope([])

const eventStream = () => {
  let heartbeat: ReturnType<typeof setInterval> | undefined
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const connected = JSON.stringify({ id: "hub-mock-connected", type: "server.connected", data: {} })
      controller.enqueue(encoder.encode(`data: ${connected}\n\n`))
      heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": hub-mock-heartbeat\n\n"))
        } catch {
          if (heartbeat) clearInterval(heartbeat)
        }
      }, 15000)
    },
    cancel() {
      if (heartbeat) clearInterval(heartbeat)
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  })
}

const notFound = (path: string) =>
  json(
    {
      type: "hub.mock.unimplemented",
      message: `The HUB OpenCode UI prototype does not implement ${path}.`,
    },
    404,
  )

const requestUrl = (input: RequestInfo | URL) => {
  if (input instanceof URL) return input
  if (typeof input === "string") return new URL(input, "https://hub-opencode.local")
  return new URL(input.url, "https://hub-opencode.local")
}

export function createHubMockFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input)
    const path = url.pathname.replace(/\/+$/, "") || "/"
    const method = init?.method ?? (input instanceof Request ? input.method : "GET")

    if (method !== "GET" && method !== "HEAD") return notFound(path)

    switch (path) {
      case "/api/info":
        return json({
          version: "2.4.2-hub-mock",
          pid: 0,
          hostname: "hub-opencode-mock",
          urls: ["https://hub-opencode.local"],
          paths: { tmp: "C:/HUB/OpenCodeMock/tmp" },
          capabilities: { persistentPty: false },
        })
      case "/api/event":
        return eventStream()
      case "/api/location":
        return json({
          directory,
          project: { id: projectID, directory, canonical: directory },
        })
      case "/api/project":
        return json([project])
      case "/api/session/active":
        return json({})
      case "/api/session":
        return json({ data: [], cursor: {} })
      case "/api/agent":
        return envelope([agent])
      case "/api/model":
        return envelope([model])
      case "/api/model/default":
        return envelope(model)
      case "/api/provider":
        return envelope([provider])
      case "/api/command":
      case "/api/integration":
      case "/api/mcp":
      case "/api/reference":
      case "/api/skill":
      case "/api/plugin":
      case "/api/permission/request":
      case "/api/form":
        return emptyEnvelope()
      case "/api/mcp/resource":
        return envelope({ resources: [], templates: [] })
      case "/api/config":
        return json([])
      case "/api/config/shell":
        return json([])
      case "/api/permission/saved":
        return json([])
      case "/api/shell":
        return emptyEnvelope()
      case "/api/vcs":
        return envelope({ provider: "git", branch: { current: "hub-mock", default: "hub-mock" } })
      case "/api/vcs/base":
        return envelope(null)
      case "/api/vcs/status":
      case "/api/vcs/diff":
        return emptyEnvelope()
      case "/api/vcs/branch":
        return envelope(["hub-mock"])
      case "/api/websearch/providers":
        return emptyEnvelope()
      case "/api/experimental/usage/limits":
        return envelope(null)
      default:
        return notFound(path)
    }
  }) as typeof fetch
}
