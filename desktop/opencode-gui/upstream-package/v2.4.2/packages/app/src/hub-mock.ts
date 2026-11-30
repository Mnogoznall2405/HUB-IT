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

const modelRef = {
  id: "hub-mock-chat",
  providerID: "hub-mock",
  variant: "default",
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
  description: "Mock primary agent. No real model or tool calls are made in this prototype.",
  mode: "primary",
  hidden: false,
  permissions: [],
  request: { settings: {}, headers: {}, body: {} },
}

const zeroTokens = () => ({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })

const envelope = (data: unknown) => json({ location, data })

const emptyEnvelope = () => envelope([])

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

const readJson = async (input: RequestInfo | URL, init?: RequestInit) => {
  const body = init?.body
  const text =
    typeof body === "string"
      ? body
      : body instanceof URLSearchParams
        ? body.toString()
        : input instanceof Request
          ? await input.text()
          : ""

  return text ? JSON.parse(text) : {}
}

type MockEvent = Record<string, unknown> & {
  id: string
  created: number
  type: string
  location: typeof location
  data: Record<string, unknown>
}

type MockSession = {
  info: Record<string, unknown> & { id: string; time: Record<string, number | undefined> }
  messages: Array<Record<string, unknown>>
  pending: Array<Record<string, unknown>>
  timers: Array<ReturnType<typeof setTimeout>>
  running: boolean
  assistant?: Record<string, unknown>
  seq: number
}

export function createHubMockFetch(): typeof fetch {
  const sessions = new Map<string, MockSession>()
  const subscribers = new Set<(event: MockEvent) => void>()
  let nextEvent = 0
  let nextMessage = 0
  let nextSession = 0

  const eventID = () => `evt_hub${(++nextEvent).toString().padStart(12, "0")}`
  const messageID = () => `msg_hub${(++nextMessage).toString().padStart(12, "0")}`
  const sessionID = () => `ses_hub${(++nextSession).toString().padStart(12, "0")}`

  const emit = (
    session: MockSession,
    type: string,
    data: Record<string, unknown>,
    options?: { durable?: false; version?: number },
  ) => {
    const durable = options?.durable !== false
    const event: MockEvent = {
      id: eventID(),
      created: Date.now(),
      type,
      location,
      data: { sessionID: session.info.id, ...data },
    }

    if (durable) {
      event.durable = {
        aggregateID: session.info.id,
        seq: ++session.seq,
        version: options?.version ?? 1,
      }
    }

    for (const subscriber of subscribers) subscriber(event)
  }

  const eventStream = () => {
    let heartbeat: ReturnType<typeof setInterval> | undefined
    let subscription: ((event: MockEvent) => void) | undefined
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const connected = JSON.stringify({ id: "hub-mock-connected", type: "server.connected", data: {} })
        controller.enqueue(encoder.encode(`data: ${connected}\n\n`))
        subscription = (event) => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
          } catch {
            if (subscription) subscribers.delete(subscription)
          }
        }
        subscribers.add(subscription)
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
        if (subscription) subscribers.delete(subscription)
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

  const schedule = (session: MockSession, delay: number, run: () => void) => {
    const timer = setTimeout(() => {
      session.timers = session.timers.filter((item) => item !== timer)
      if (!sessions.has(session.info.id)) return
      run()
    }, delay)
    session.timers.push(timer)
  }

  const clearTimers = (session: MockSession) => {
    for (const timer of session.timers) clearTimeout(timer)
    session.timers = []
  }

  const finishAssistant = (session: MockSession, interrupted = false) => {
    const assistant = session.assistant
    if (!session.running) return

    if (!assistant) {
      session.running = false
      session.info.time.idle = Date.now()
      session.info.time.updated = session.info.time.idle
      session.info.outcome = interrupted ? "interrupted" : "succeeded"
      emit(session, interrupted ? "session.execution.interrupted" : "session.execution.succeeded", interrupted ? { reason: "user" } : {})
      session.messages.push({
        id: eventID().replace(/^evt_/, "msg_"),
        type: "idle",
        outcome: interrupted ? "interrupted" : "succeeded",
        time: { created: Date.now() },
      })
      return
    }

    const assistantID = assistant.id as string
    const finished = Date.now()
    assistant.time = { ...(assistant.time as Record<string, number>), completed: finished }
    assistant.finish = interrupted ? "error" : "stop"
    assistant.cost = 0
    assistant.tokens = zeroTokens()

    emit(session, "session.text.ended", {
      assistantMessageID: assistantID,
      ordinal: 0,
      text: ((assistant.content as Array<{ text?: string }>)[0]?.text ?? "") as string,
    })
    emit(session, "session.step.streamed", { assistantMessageID: assistantID })
    emit(session, "session.step.ended", {
      assistantMessageID: assistantID,
      finish: interrupted ? "error" : "stop",
      cost: 0,
      tokens: zeroTokens(),
    })
    session.running = false
    session.info.time.idle = Date.now()
    session.info.time.updated = session.info.time.idle
    session.info.outcome = interrupted ? "interrupted" : "succeeded"
    emit(session, interrupted ? "session.execution.interrupted" : "session.execution.succeeded", interrupted ? { reason: "user" } : {})
    session.messages.push({
      id: eventID().replace(/^evt_/, "msg_"),
      type: "idle",
      outcome: interrupted ? "interrupted" : "succeeded",
      time: { created: Date.now() },
    })
  }

  const interrupt = (session: MockSession) => {
    if (!session.running) return { interrupted: false }
    clearTimers(session)
    finishAssistant(session, true)
    return { interrupted: true }
  }

  const runPrompt = (session: MockSession, prompt: Record<string, unknown>, id: string) => {
    const text = String(prompt.text ?? "")
    const created = Date.now()
    const inboxItem = {
      type: "user",
      delivery: prompt.delivery ?? "steer",
      payload: {
        text,
        ...(prompt.files ? { files: prompt.files } : {}),
        ...(prompt.agents ? { agents: prompt.agents } : {}),
        ...(prompt.skills ? { skills: prompt.skills } : {}),
        ...(prompt.metadata ? { metadata: prompt.metadata } : {}),
      },
    }
    const admitted = {
      id,
      sessionID: session.info.id,
      time: { created },
      ...inboxItem,
    }

    session.pending.push(admitted as Record<string, unknown>)
    emit(session, "session.inbox.enqueued", { inboxID: id, item: inboxItem })

    schedule(session, 20, () => {
      session.pending = session.pending.filter((item) => item.id !== id)
      session.messages.push({
        id,
        type: "user",
        text,
        time: { created: Date.now() },
        ...(prompt.metadata ? { metadata: prompt.metadata } : {}),
      })
      emit(session, "session.inbox.delivered", { inboxID: id })
    })

    schedule(session, 60, () => {
      session.running = true
      session.info.time.busy = Date.now()
      session.info.time.updated = session.info.time.busy
      emit(session, "session.execution.started", {})
    })

    const assistantID = messageID()
    const answer =
      "Это демонстрационный потоковый ответ HUB mock backend. Реальный OpenCode runtime, документы, инструменты и LLM Gateway ещё не подключены."

    schedule(session, 100, () => {
      const assistant = {
        id: assistantID,
        type: "assistant",
        agent: (session.info.agent as string | undefined) ?? agent.id,
        model: (session.info.model as typeof modelRef | undefined) ?? modelRef,
        content: [],
        time: { created: Date.now() },
      }
      session.assistant = assistant as Record<string, unknown>
      session.messages.push(assistant as Record<string, unknown>)
      emit(session, "session.step.started", {
        assistantMessageID: assistantID,
        agent: assistant.agent,
        model: assistant.model,
        started: Date.now(),
      })
    })

    schedule(session, 260, () => emit(session, "session.step.first-token", { assistantMessageID: assistantID }))
    schedule(session, 280, () => {
      const assistant = session.assistant
      if (!assistant) return
      ;(assistant.content as Array<Record<string, unknown>>).push({ type: "text", text: "" })
      emit(session, "session.text.started", { assistantMessageID: assistantID, ordinal: 0 })
    })

    const chunks = answer.match(/.{1,18}(?:\s|$)/gs) ?? [answer]
    chunks.forEach((chunk, index) => {
      schedule(session, 360 + index * 90, () => {
        const assistant = session.assistant
        if (!assistant || !session.running) return
        const content = assistant.content as Array<{ type: string; text: string }>
        if (!content[0]) return
        content[0].text += chunk
        emit(session, "session.text.delta", { assistantMessageID: assistantID, ordinal: 0, delta: chunk }, { durable: false })
      })
    })

    schedule(session, 430 + chunks.length * 90, () => finishAssistant(session))
  }

  const createSession = (payload: Record<string, unknown>) => {
    const id = typeof payload.id === "string" && payload.id.startsWith("ses") ? payload.id : sessionID()
    const created = Date.now()
    const info = {
      id,
      projectID,
      agent: payload.agent ?? agent.id,
      model: payload.model ?? modelRef,
      cost: 0,
      tokens: zeroTokens(),
      time: { created, updated: created, busy: undefined, idle: undefined, viewed: undefined, archived: undefined },
      title: payload.title ?? undefined,
      location,
      metadata: payload.metadata ?? undefined,
      permissions: payload.permissions ?? undefined,
    }
    const session: MockSession = {
      info: info as MockSession["info"],
      messages: [],
      pending: [],
      timers: [],
      running: false,
      seq: 0,
    }
    sessions.set(id, session)
    emit(session, "session.created", {
      projectID,
      location,
      slug: id,
      title: info.title,
      agent: info.agent,
      model: info.model,
      metadata: info.metadata,
      permissions: info.permissions,
      version: "hub-mock-1",
    })

    return session
  }


  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input)
    const path = url.pathname.replace(/\/+$/, "") || "/"
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()

    if (method === "POST" && path === "/api/session") {
      const session = createSession(await readJson(input, init))
      return envelope(session.info)
    }

    const sessionAction = path.match(/^\/api\/session\/([^/]+)(?:\/([^/]+))?$/)
    if (sessionAction) {
      const [, id, action] = sessionAction
      const session = sessions.get(id)
      if (!session) return notFound(path)

      if (!action && method === "GET") return envelope(session.info)
      if (action === "message" && method === "GET") return json({ data: session.messages, cursor: {} })
      if (action === "inbox" && method === "GET") return envelope(session.pending)
      if (action === "prompt" && method === "POST") {
        const prompt = await readJson(input, init)
        const id = typeof prompt.id === "string" && prompt.id.startsWith("msg_") ? prompt.id : messageID()
        runPrompt(session, prompt, id)
        const admitted = session.pending.find((item) => item.id === id)
        return envelope(admitted)
      }
      if (action === "interrupt" && method === "POST") return json(interrupt(session))

      return notFound(path)
    }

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
        return json(
          Object.fromEntries(
            [...sessions.values()].filter((session) => session.running).map((session) => [session.info.id, { type: "running" }]),
          ),
        )
      case "/api/session":
        return json({
          data: [...sessions.values()]
            .map((session) => session.info)
            .sort((a, b) => (b.time.updated ?? 0) - (a.time.updated ?? 0)),
          cursor: {},
        })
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
