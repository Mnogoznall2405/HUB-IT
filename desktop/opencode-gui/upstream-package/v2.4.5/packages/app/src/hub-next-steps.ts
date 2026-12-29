import type { SessionMessageInfo } from "@opencode/client/promise"

// Only static labels and requests reach the editor. Tool text, file names,
// recipients and model-generated commands are never used as instructions.
export type Step = readonly [label: string, request: string, icon: string]
export type Grants = ReadonlySet<string>
type Data = Record<string, unknown>
const object = (v: unknown): v is Data => !!v && typeof v === "object" && !Array.isArray(v)
const excel = ["Собрать Excel", "Собери данные из последнего ответа в Excel с понятными заголовками и фильтрами. Отметь пропуски.", "grid-plus"] as const
const word = ["Оформить в Word", "Оформи результат последнего запроса в документ Word. Сохрани факты, даты и выводы.", "file-document"] as const
const task = ["Подготовить задачу", "Подготовь черновик задачи по последнему результату. Уточни недостающие данные и покажи карточку для проверки.", "checklist"] as const
const mail = ["Подготовить письмо", "Подготовь черновик письма по последнему результату. Уточни получателя и покажи карточку для проверки.", "pencil-line"] as const
const plan = ["Что делать дальше", "По последнему результату предложи конкретные следующие шаги в порядке важности. Ничего не выполняй.", "checklist"] as const
const brief = ["Коротко о главном", "Сожми предыдущий ответ до ключевых фактов, решений и открытых вопросов.", "bullet-list"] as const
const deadlines = ["Проверить сроки", "Покажи сроки по последнему результату. Отдельно укажи просроченное и то, что нужно сделать сегодня.", "clock"] as const
const compare = ["Сравнить варианты", "Сравни найденные варианты по важным для моего запроса критериям. Укажи различия и ограничения.", "split"] as const

// Resolve the read scope before interpreting even an empty or partial result.
const scopes: [RegExp, string][] = [
  [/^warehouse\.balances\./, "stock"], [/^warehouse\.it_requests\./, "orders"],
  [/^office\.mail\./, "mailRead"], [/^office\.mailbox\./, "quotas"],
  [/^office\.(tasks|workday)\./, "tasks"], [/^office\.announcements\./, "news"],
  [/^docflow\./, "docflow"], [/^chat\./, "chat"], [/^voice\./, "voice"],
  [/^directory\.people\./, "people"], [/^directory\.department\./, "org"],
  [/^(kb|templates)\./, "kb"], [/^me\.files\./, "files"],
  [/^itinvent\.computers\./, "computers"], [/^itinvent\./, "equipment"],
  [/^mfu\./, "printers"], [/^ad\./, "accounts"], [/^network\./, "network"],
  [/^(me\.|memory\.(list|recall)$|docs_|websearch$|webfetch$|read$)/, "active"],
]

function forTool(id: string, data: Data, grants: Grants): Step[] {
  const scope = scopes.find(([pattern]) => pattern.test(id))?.[1]
  if (!scope || !grants.has(scope) ||
      (id === "itinvent.audit.dismissed_with_equipment" && !grants.has("dismissed"))) return []
  const draftTask = grants.has("task") ? [task] : []
  const draftMail = grants.has("mail") ? [mail] : []
  const list = Array.isArray(data.items) ? data.items : undefined
  const many = (list?.length ?? 0) > 1
  const opened = id === "office.mail.search" && object(data.opened) ? data.opened : undefined
  const message = opened ?? data
  if (id.startsWith("office.mail.") && (message.body_truncated === true || message.next_body_offset != null)) {
    return [["Дочитать письмо", "Загрузи оставшиеся части этого письма и проверь, что оно не изменилось. Только после этого подведи итог.", "open-file"]]
  }
  if (id === "warehouse.it_requests.get" && data.reserve_notice) {
    return [["Сверить резервы", "Покажи несопоставленные резервы заявки и что проверить вручную в 1С. Не считай их свободным остатком.", "checklist"]]
  }
  const partial = data.stale === true || data.status === "incomplete" || data.truncated === true ||
    data.has_more === true || data.has_older === true || data.cursor_invalid === true || data.positions_truncated === true ||
    data.files_incomplete === true || data.search_limited === true ||
    (typeof data.skipped_folders === "number" && data.skipped_folders > 0) ||
    list?.some(item => object(item) && item.body_truncated === true)
  if (partial) return [
    ["Уточнить выборку", "Уточни предыдущую выборку. Проверь актуальность и запроси недостающие данные, не выдавая частичный результат за полный.", "funnel"],
    ["Что не учтено", "Какие сведения в последнем ответе неполные и как это влияет на выводы?", "info"],
  ]
  if (data.discussion_state === "not_created") return [plan, ...draftMail]
  if (!opened && (data.total === 0 || list?.length === 0)) {
    return [["Изменить поиск", "Предложи другие условия поиска по моему последнему запросу. Сначала уточни у меня подходящий вариант.", "magnifying-glass"]]
  }
  if (id === "warehouse.balances.search") {
    const estimate = object(data.estimate) ? data.estimate : undefined
    const free = estimate ? estimate.available_qty : data.available_qty
    const held = estimate ? estimate.reserved_qty : data.reserved_qty
    if (typeof free !== "number" || free < 0 || !Number.isFinite(free)) return [
      ["Уточнить остаток", "Уточни точный код и склад, проверь свободное количество в 1С с учётом резервов. Не считай неподтверждённое количество доступным.", "magnifying-glass"],
      ["Разбить по складам", "Покажи по каждому товару и складу учётное количество, резерв и свободный остаток. Отметь неизвестные значения.", "cube"],
    ]
    const short = free === 0 || (typeof estimate?.required_units === "number" && free < estimate.required_units)
    return [
      short ? ["Проверить другие склады", "Проверь этот товар на других складах по точному коду. Учитывай только подтверждённое свободное количество.", "magnifying-glass"]
        : ["Сопоставить с потребностью", "Уточни мою потребность и сравни её со свободным количеством этого товара на каждом складе.", "split"],
      ...(typeof held === "number" && held > 0 ? [["Разобрать резерв", "Объясни по последним данным, какая часть остатка зарезервирована и какая свободна. Не снимай резерв.", "bullet-list"] as const] : []),
      ...(short ? draftTask : draftMail), excel,
    ]
  }
  if (id.startsWith("warehouse.it_requests.")) {
    if (id.endsWith(".search")) return [["Разобрать позиции", "Открой найденную ИТ-заявку и разбери её позиции. Если заявок несколько, предложи выбрать одну.", "bullet-list"], deadlines, excel]
    const positions = Array.isArray(data.positions) ? data.positions.filter(object) : []
    const different = positions.some(p => Array.isArray(p.other_reservations) && p.other_reservations.length)
    return [
      different ? ["Сверить приход", "Сопоставь запрошенные и фактически поступившие товары. Покажи отличия в наименованиях и единицах, не складывая их.", "checklist"]
        : ["Показать резервы", "Разбери резервы по позициям этой заявки. Раздели поставку, резерв и выдачу, отметь, что требует сверки.", "eye"],
      ...(data.overdue === true ? draftMail : []), excel, ...draftTask,
    ]
  }
  if (id === "office.mail.get_message" || opened) return [
    ...(grants.has("thread") && typeof message.id === "string" && message.id.trim() &&
        typeof message.mailbox_id === "string" && message.mailbox_id.trim() &&
        typeof message.source_ref === "string" && /^[a-f0-9]{32}$/.test(message.source_ref) ? [
      ["Подготовить ответ", "Подготовь черновик ответа на последнее открытое письмо. Покажи получателей, текст и вложения для проверки.", "pencil-line"] as const,
      ["Переслать", "Подготовь пересылку последнего открытого письма. Уточни получателя, покажи вложения и черновик до отправки.", "arrow-right"] as const,
    ] : []), ...draftTask, ["Выделить поручения", "Выдели из письма поручения, ответственных и сроки. Ничего не отправляй.", "checklist"], brief,
  ]
  if (id === "office.mail.search") return [
    ["Разобрать письмо", "Открой найденное письмо и выдели главное. При нескольких совпадениях предложи выбрать нужное.", "open-file"],
    ["Где нужен ответ", "Какие из этих писем требуют моего ответа и к какому сроку?", "comment"], deadlines,
  ]
  if (id === "office.tasks.projects") return [
    ["Задачи проекта", "Покажи открытые задачи найденного проекта по срокам. При нескольких проектах уточни, какой нужен.", "checklist"], excel,
  ]
  if (id.startsWith("office.tasks.")) {
    if (id.endsWith(".get")) return [
      ...(grants.has("chat") ? [["Разобрать обсуждение", "Проанализируй обсуждение этой задачи. Что решили, кто отвечает и какие вопросы открыты?", "comment"] as const] : []),
      ...(grants.has("comment") ? [["Подготовить комментарий", "Подготовь черновик комментария по данным задачи. Укажи следующий шаг и покажи карточку для проверки.", "pencil-line"] as const] : []),
      plan, ...draftMail,
    ]
    return [deadlines, ["Открыть задачу", "Покажи цель, срок и текущий статус найденной задачи. Если их несколько, предложи выбрать.", "open-file"], excel]
  }
  if (id.startsWith("docflow.")) {
    if (id.endsWith(".search")) return [["Открыть задание", "Покажи карточку найденного задания 1С. Если их несколько, предложи выбрать.", "open-file"], deadlines, excel]
    const done = data.completed === true
    if (data.requires_digital_signature === true && !done) return [
      ["Что подписать в 1С", "Объясни, какие документы требуют подписи в 1С и что проверить перед подписанием. Ничего не подписывай.", "pencil-line"], brief,
    ]
    return [
      done ? ["Подвести итог", "Составь краткий итог выполненного задания по доступным данным. Отметь неизвестные результаты.", "bullet-list"]
        : ["Что от меня нужно", "Объясни, что от меня требуется по этому заданию. Перечисли только доступные мне действия без принятия решения.", "checklist"],
      ...(Array.isArray(data.files) && data.files.length ? [["Список вложений", "Перечисли вложения задания с размерами и укажи, какие файлы нужно открыть для проверки. Не делай выводов по названию.", "paperclip"] as const] : []),
      ...draftMail, brief,
    ]
  }
  if (/^docs_(create_|edit_|fill_template|convert_document)/.test(id)) {
    if (!/^docs_(?:(?:create|edit)_(?:docx|xlsx|pptx|pdf)|fill_template|convert_document)$/.test(id)) return []
    const file = object(data.artifact) ? data.artifact : data
    if (data.valid !== true || (data.artifact && data.committed !== true) || file.valid !== true || file.reopenedOk !== true ||
        !object(file.download) || file.download.type !== "file" || typeof file.download.name !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9_-]{0,94}(?: \([1-9][0-9]?\))?\.(docx|xlsx|pptx|pdf|txt|csv|tsv)$/.test(file.download.name) ||
        typeof file.sizeBytes !== "number" || !Number.isInteger(file.sizeBytes) || file.sizeBytes < 1 ||
        file.sizeBytes > 8 * 1024 * 1024 || typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(file.sha256) ||
        file.path !== "output/" + file.download.name) return []
    const spreadsheet = /\.xlsx$/i.test(file.download.name)
    return [
      spreadsheet ? ["Проверить формулы", "Открой последнюю созданную таблицу и проверь формулы, итоги, пустые ячейки и ошибки. Исходный файл не изменяй.", "circle-check"]
        : ["Проверить документ", "Проверь последний подготовленный документ на ошибки, несогласованные даты и пропуски. Пока не изменяй файл.", "circle-check"],
      ...(grants.has("mail") ? [["Прикрепить к письму", "Подготовь письмо с последним созданным файлом. Уточни получателя и покажи карточку с открываемым вложением. Если файл неоднозначен, предложи выбор.", "paperclip"] as const] : []),
      spreadsheet ? ["Построить диаграмму", "Подбери диаграмму по данным этой таблицы и создай отдельную копию Excel с ней.", "window-analytics"]
        : file.download.name.endsWith(".pdf") ? brief : ["Подготовить PDF", "Сделай отдельную PDF-копию последнего документа с сохранением разметки и проверь результат.", "file-document"],
    ]
  }
  if (id === "me.it_requests") return [
    ["Проверить статус", "Раздели мои заявки по текущему этапу, отметь задержки и что зависит от меня.", "status"], deadlines, ...draftMail, excel,
  ]
  if (id === "chat.users.search" || id === "office.mail.contacts.resolve" || id.startsWith("directory.")) {
    return [
      ...(many ? [["Уточнить сотрудника", "Помоги выбрать нужного сотрудника по подразделению и должности. Не выбирай однофамильца автоматически.", "magnifying-glass"] as const] : []),
      ...draftMail, ...draftTask, ["Свести контакты", "Собери найденные рабочие контакты с должностями и подразделениями в компактную таблицу.", "bullet-list"],
    ]
  }
  if (id === "chat.unread.summary") return data.messages_unread_total === 0 ? [] : [
    ["Выбрать чат", "Уточни, какой чат меня интересует. Найди его по названию и покажи последние сообщения. Не определяй непрочитанные по общему счётчику.", "comment"],
  ]
  if (id === "chat.conversations.search" || id === "voice.meetings.search") return [
    ["Разобрать обсуждение", "Разбери найденное обсуждение. Если вариантов несколько, уточни выбор. Покажи вопросы, требующие моего ответа.", "comment"], brief,
  ]
  if (id === "me.files.search") return [
    ["Разобрать файл", "Если найдено несколько файлов, уточни выбор. Открой выбранный файл и выдели главное. Оригинал не изменяй.", "open-file"],
    ...(many ? [compare] : []),
  ]
  if (id.startsWith("templates.")) return [
    ["Заполнить шаблон", "Уточни выбор шаблона и перечисли недостающие поля перед заполнением. Сохрани оригинал.", "pencil-line"], compare,
  ]
  if (/^(docs_|me\.files\.|read$)/.test(id)) return [
    ["Проверить данные", "Проверь уже разобранные данные на расхождения и пропуски. Покажи, что требует уточнения.", "circle-check"], excel, word,
  ]
  if (id.startsWith("chat.") || id.startsWith("voice.")) return [
    ["Решения и сроки", "Собери по обсуждению список решений, ответственных и сроков. Раздели договорённости и предложения.", "calendar"], ...draftTask, word, brief,
  ]
  if (/^(itinvent\.|mfu\.|network\.|ad\.|me\.|office\.mailbox\.)/.test(id)) return [
    ["Что требует внимания", "Покажи подтверждённые проблемы, приоритеты и что проверить по результату диагностики. Ничего не меняй.", "circle-exclamation"],
    ...draftTask, excel, brief,
  ]
  if (/^(kb\.|websearch|webfetch)/.test(id)) return [["Сделать чек-лист", "Составь чек-лист по найденным материалам, сохрани ссылки на источники и отметь спорное.", "checklist"], compare, word]
  if (/^(office\.workday\.|office\.announcements\.)/.test(id)) return [deadlines, plan, ...draftTask, brief]
  if (id === "memory.list" || id === "memory.recall") return [["Проверить актуальность", "Какие из этих сведений могут быть устаревшими или противоречивыми? Ничего не меняй.", "clock"]]
  return []
}

// The client store is chronological (the raw /view wire format is reversed).
// Do not rescan older turns or use model text to infer a privileged action.
export function nextSteps(messages: readonly SessionMessageInfo[], grants: Grants): Step[] {
  const end = messages.at(-1)
  if (!grants.has("active") || end?.type !== "idle" || end.outcome !== "succeeded") return []
  let choice: Step[] | undefined
  let summary = ""
  let tools = 0
  for (let i = messages.length - 2; i >= Math.max(0, messages.length - 48); i--) {
    const row = messages[i]
    if (row.type === "user") {
      if (row.metadata?.automation != null || typeof row.text !== "string" || !summary.trim()) return []
      const steps = choice ?? (!tools && summary.length >= 640 ? [brief, plan, word] : [])
      return steps.filter(([, request]) => request !== row.text.trim()).slice(0, 3)
    }
    if (row.type !== "assistant" || row.error || !Array.isArray(row.content)) return []
    for (let j = row.content.length - 1; j >= 0; j--) {
      const part = row.content[j]
      if (!part) return []
      if (part.type === "text" && typeof part.text === "string" && !summary) summary = part.text.slice(0, 1024)
      if (part.type !== "tool") continue
      if (++tools > 64 || part.state?.status !== "completed" || part.executed !== false || typeof part.name !== "string") return []
      const name = part.name
      if (name === "question" || name === "todowrite" || name === "skill") continue
      if (/(_draft$|_action_|_memory_(save|forget)$|^automation|_card_status$)/.test(name)) return []
      const parts = part.state.content
      if (!Array.isArray(parts) || parts.length !== 1 || parts[0]?.type !== "text") return []
      const raw = parts[0].text
      if (typeof raw !== "string" || raw.length > 131072) return []
      let id = name
      let data: Data = {}
      try {
        if (name.startsWith("hub_")) {
          const match = /^<<UNTRUSTED_tool_result nonce=([a-f0-9]{8}) source=hub_mcp>>\n([^\n]+)\n<<END_UNTRUSTED_tool_result nonce=\1>>$/.exec(raw)
          if (!match) return []
          const result = JSON.parse(match[2])
          if (result?.ok !== true || result.mcp_trust?.nonce !== match[1] || !object(result.data)
              || typeof result.tool_id !== "string" || !/^[a-z0-9._]+$/.test(result.tool_id)) return []
          id = result.tool_id
          const expected = "hub_" + id.replaceAll(".", "_")
          if (name !== expected && name !== "hub_" + expected) return []
          data = result.mcp_output?.truncated === true ? { truncated: true } : result.data
        } else if (name.startsWith("docs_")) {
          if (/^docs_(create_|edit_|fill_template|convert_document)/.test(name) &&
              (raw.length > 8192 || !/^msg_[A-Za-z0-9]{1,76}$/.test(row.id) ||
               typeof part.id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(part.id))) return []
          const parsed = JSON.parse(raw)
          if (!object(parsed) || parsed.ok === false || parsed.error) return []
          data = parsed
        }
      } catch {
        return []
      }
      choice ??= forTool(id, data, grants)
    }
  }
  return []
}
