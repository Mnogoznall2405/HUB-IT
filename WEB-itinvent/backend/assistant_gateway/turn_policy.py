"""Admission and conservative first-turn optimization for OpenCode."""
import json
import re
import secrets

_NUMBER = r"[0-9]{1,4}(?:[.,][0-9]{1,2})?"
_SIMPLE = re.compile(
    rf"(?:привет|здравствуйте|доброе утро|добрый (?:день|вечер)|hello|hi|"
    rf"(?:(?:сколько(?: будет)?|посчитай|вычисли)\s+)?{_NUMBER}\s*(?:[+*/×−-]|%\s*от)\s*{_NUMBER})[?!.]?",
    re.IGNORECASE,
)


# The incoming OpenCode catalogue is rebuilt on every request. These are selection hints only.
_DELEGATION = re.compile(
    r"агент|делегир|помощник|исполнител|agent|delegat|spawn|отдельн\w* вет|раздели работу",
    re.IGNORECASE,
)
_DOCUMENT = re.compile(r"\.(?:docx|xlsx|csv)(?!\w)", re.IGNORECASE)
_LOOKUP = re.compile(
    r"^(?:найди|покажи|какой|какая|как называется|на какой стадии|где|статус)\s",
    re.IGNORECASE,
)
_SEARCHES = (
    (re.compile(r"\b(?:письм|почт)", re.I), "hub_hub_office_mail_search"),
    (re.compile(r"\bзадач", re.I), "hub_hub_office_tasks_search"),
    (re.compile(r"\bзадани", re.I), "hub_hub_docflow_tasks_search"),
    (re.compile(r"\bзаявк", re.I), "hub_hub_warehouse_it_requests_search"),
)
_COMPOUND = re.compile(
    r"[\n;]|\b(?:и|затем|после|все|всё|всех|сравн\w*|свер\w*|проверь|проанализ\w*|"
    r"подготов\w*|созда\w*|отправ(?!ител)\w*|ответь|перешл\w*|посчитай|рассчитай)\b",
    re.IGNORECASE,
)


def _single_lookup(text: str, names: set[str]) -> bool:
    if len(text) > 160 or not _LOOKUP.match(text) or _COMPOUND.search(text):
        return False
    matches = [tool for pattern, tool in _SEARCHES if pattern.search(text)]
    return len(matches) == 1 and matches[0] in names


def _defer_for_lookup(name: str) -> bool:
    # Only defer creation, editing and confirmation cards. Keep every search,
    # including discovery, for ambiguous service names or missing permissions.
    return name.endswith("_draft") or name.startswith(("docs_create_", "docs_edit_"))


def _tools(request: dict) -> set[str]:
    return {t["function"]["name"] for t in request.get("tools") or ()}


_NORMAL_WAIT = (0.15, 0.35, 0.5, 1, 1, 1, 1)
_PARALLEL_WAIT = _NORMAL_WAIT + (1, 2, 2, 2)


def slot_delays(request: dict) -> tuple[float, ...]:
    """Only scheduling hints, never authorization or an extra provider slot."""
    names = _tools(request)
    if "execute" not in names or not ({"subagent", "read"} & names):
        return ()
    # Either the parent status or a read-only child may be the third arrival.
    if "subagent" not in names and "docs_read_document" in names:
        return _PARALLEL_WAIT
    for message in reversed(request["messages"]):
        if message["role"] == "tool":
            continue
        if message["role"] == "assistant" and any(
            call["function"]["name"] == "subagent" for call in message.get("tool_calls") or ()
        ):
            return _PARALLEL_WAIT
        break
    return _NORMAL_WAIT


def _complete_document_batch(messages: list[dict]) -> bool:
    """Only the first response to an uninterrupted parallel read of supplied files."""
    turn = [m for m in messages if m["role"] != "system"]
    if len(turn) < 4 or turn[0]["role"] != "user" or turn[1]["role"] != "assistant":
        return False
    text = turn[0].get("content")
    if (not isinstance(text, str) or len(text) > 4096 or _DELEGATION.search(text)
            or not _DOCUMENT.search(text)):
        return False
    calls = turn[1].get("tool_calls") or []
    if len(calls) != len(turn) - 2 or any(c["function"]["name"] != "docs_read_document" for c in calls):
        return False
    pending = {call["id"] for call in calls}
    for result in turn[2:]:
        key = result.get("tool_call_id")
        if result["role"] != "tool" or key not in pending:
            return False
        pending.remove(key)
        try:
            data = json.loads(result.get("content"))
        except (TypeError, ValueError, RecursionError):
            return False
        if (not isinstance(data, dict) or data.get("truncated") is not False
                or data.get("warnings") != [] or not isinstance(data.get("text"), str)
                or not data["text"].strip()):
            return False
    return not pending


_INVENTORY_PREFIX = "hub_hub_itinvent_"
_INVENTORY_READ = re.compile(
    r"^(?:в инвентаре|по истори\w*|кто|у кого|за кем|где|что|как\w*|сколько|"
    r"найди|покажи|посмотри|проверь|перечисли|назови|есть ли|чей|остаток)\b", re.I,
)
_OTHER_WORK = re.compile(
    r"[\n;]|\b(?:1[сc]|excel|word|pdf|почт\w*|пись\w*|задач\w*|заяв\w*|документ\w*|"
    r"файл\w*|отч[её]т\w*|выгруз\w*|таблиц\w*|чат\w*|акт\w*|напом\w*|сравн\w*|свер\w*|"
    r"затем|после|подготов\w*|пришли|созда\w*|сдела\w*|состав\w*|отправ\w*|оформ\w*|"
    r"перешл\w*|спиш\w*|спис\w*ние|переда\w*|перенес\w*|перемест\w*|замен\w*|"
    r"поменя\w*|измен[ия]\w*|обнов\w*|установ\w*|добав\w*|удал\w*|запиш\w*)\b", re.I,
)


def _inventory_read_tools(text: str) -> set[str]:
    # The single-catalog shortcut must not hide multi-catalog or dismissal reports.
    if re.search(r"\b(?:баз(?:ам|ах|ами|ы)|бд|уволен\w*)\b", text, re.I):
        return set()
    if (len(text) > 240 or not _INVENTORY_READ.search(text) or _OTHER_WORK.search(text)
            or _DELEGATION.search(text) or _DOCUMENT.search(text)):
        return set()
    topics = set()
    if re.search(r"\b(?:расходник\w*|расходн\w+ материал\w*)", text, re.I):
        if re.search(r"\b(?:филиал|склад|подразделен|кабинет|помещен)", text, re.I):
            return set()  # A branch name must first be resolved to a numeric stock branch_no.
        topics.add("consumables_search")
    if re.search(r"\b(?:инвентарн\w*|серийн\w*)\s+(?:ном\w*|№)", text, re.I):
        if re.search(r"\bистори", text, re.I):
            if not re.search(r"\bинвентарн\w* (?:ном\w*|№)\s*\d", text, re.I):
                return set()
            topics.add("equipment_history")
        else:
            topics.add("equipment_search")
    if re.search(r"\bмодел", text, re.I) and re.search(r"\bфилиал", text, re.I):
        topics.add("equipment_list_by_branch")
    if re.search(r"\bчислится за\b|\bзакреплен\w* за\b", text, re.I) and re.search(r"\bинвентар", text, re.I):
        topics.update(("employee_search", "employee_list_equipment"))
    if "employee_search" in topics or "equipment_list_by_branch" in topics:
        # "Перечисли все инвентарные номера" requests a column, not a second search.
        if not re.search(r"\b(?:ном\w*|№)\s*[A-ZА-Я0-9-]*\d", text, re.I):
            topics.discard("equipment_search")
    return {_INVENTORY_PREFIX + topic for topic in topics}


def _inventory_results_ready(messages: list[dict], wanted: set[str]) -> bool:
    # Re-open the full catalogue on a partial batch, ambiguity, retry or new user turn.
    seen = set()
    while messages:
        first = messages[0]
        calls = first.get("tool_calls") or []
        if first["role"] != "assistant" or not calls or len(messages) <= len(calls):
            return False
        pending = {}
        for call in calls:
            name = call["function"]["name"]
            if name not in wanted or name in seen or call["id"] in pending:
                return False
            seen.add(name)
            pending[call["id"]] = name
        for result in messages[1:len(calls) + 1]:
            name = pending.pop(result.get("tool_call_id"), None)
            body = result.get("content")
            if result["role"] != "tool" or not name or not isinstance(body, str):
                return False
            if body.startswith("<<UNTRUSTED_tool_result"):
                body = body.partition("\n")[2].rpartition("\n<<END_UNTRUSTED_tool_result")[0]
            try:
                payload = json.loads(body)
            except (ValueError, RecursionError):
                return False
            if not isinstance(payload, dict) or payload.get("ok") is not True:
                return False
            data = payload.get("data")
            meta = payload.get("mcp_output", {})
            if not isinstance(meta, dict) or meta.get("truncated"):
                return False
            if (not isinstance(data, dict) or not data or data.get("total") == 0
                    or data.get("truncated") or data.get("source_truncated") or data.get("has_more")):
                return False
            if name.endswith("_employee_search") and data.get("total") != 1:
                return False
        messages = messages[len(calls) + 1:]
    return True


def _prepare_inventory_read(request: dict) -> bool:
    """Short auto lookups only. Keep OpenCode discovery and restore the catalog on fallback."""
    turn = [m for m in request["messages"] if m["role"] != "system"]
    if (not turn or request["messages"][-len(turn):] != turn or turn[0]["role"] != "user"
            or not isinstance(turn[0].get("content"), str)):
        return False
    wanted = _inventory_read_tools(turn[0]["content"].strip())
    if not wanted:
        return False
    names = _tools(request)
    if not {"execute", "subagent"} <= names or not wanted <= names:
        return False
    if _INVENTORY_PREFIX + "equipment_search" in wanted and _INVENTORY_PREFIX + "equipment_get_card" in names:
        wanted.add(_INVENTORY_PREFIX + "equipment_get_card")
    if not _inventory_results_ready(turn[1:], wanted):
        return False
    keep = wanted | {"execute", "question"}
    request["tools"] = [t for t in request["tools"] if t["function"]["name"] in keep]
    instructions = ["Вызывай предложенные инструменты напрямую. Явно указанную базу передай в database_id, при отказе остановись."]
    if _INVENTORY_PREFIX + "equipment_list_by_branch" in wanted:
        instructions.append("Модель и филиал передавай вместе в model_name и branch_name.")
    if _INVENTORY_PREFIX + "employee_search" in wanted:
        instructions.append("Сотрудника ищи по указанному ФИО, отдел сверь в результате. При неоднозначности уточни.")
    instructions.append("Независимые чтения вызывай вместе. Следуй пагинации, не дублируй полный ответ через справочники.")
    request["messages"] = [*request["messages"][:-len(turn)], {
        "role": "system",
        "content": " ".join(instructions),
    }, *turn]
    return True


_CREATE_OFFICE = re.compile(
    r"^(?:создай|сделай|составь|подготовь|сформируй)\s+(?:мне\s+)?(?:один\s+)?(?:нов\w+\s+)?"
    r"(?:(?:документ|файл|таблиц\w*|книг\w*)\s+)?(?:в\s+)?(excel|word|xlsx|docx)\b", re.I,
)
_NEEDS_SOURCE = re.compile(
    r"\.(?:csv|tsv|xls|xlsm|ods|doc|odt|txt|rtf|json|pdf)\b|\b(?:склад\w*|резерв\w*|остат\w*|баз[аеуы]|"
    r"реестр\w*|выборк\w*|отдел\w*|факт\w*|задолж\w*|договор\w*|статус\w*|подразделен\w*)\b|"
    r"\bиз\s+(?![0-9а-яё]+\s+(?:строк|столб|колон))|\bпо\s+|"
    r"input/|https?://|attached file|\b(?:из|по|на основе)\s+(?:данн|файл|истори|мо|таблиц|списк|почт|документ)|"
    r"\b(?:найди|возьми|прочи\w*|данны\w*|откро\w*|получи\w*|проверь|запрос\w*|письм\w*|почт\w*|"
    r"выгруз\w*|сотрудник\w*|справочник\w*|шаблон\w*|предыдущ\w*|прикрепл\w*|вложен\w*|"
    r"задач\w*|заявк\w*|1[сc]|hub|инвентар\w*|скилл\w*|навык\w*|сайт\w*|искать|"
    r"источник\w*|веб\w*|подпис\w*|сравн\w*|свер\w*|pdf|отправь|перешли|разошли)\b", re.I,
)


def _prepare_new_office(request: dict) -> bool:
    """Prioritize a local creation tool only for self-contained, fresh document requests."""
    messages = request["messages"]
    start = next((i for i in reversed(range(len(messages))) if messages[i]["role"] == "user"), None)
    if start is None:
        return False
    turn = messages[start:]
    if not turn or turn[0]["role"] != "user" or not isinstance(turn[0].get("content"), str):
        return False
    text = turn[0]["content"].strip()
    match = _CREATE_OFFICE.match(text)
    if (not match or len(text) > 1600 or _DELEGATION.search(text) or _NEEDS_SOURCE.search(text)
            or not re.search(r"\b\d+\b", text)
            or len(_DOCUMENT.findall(text)) > 1 or re.search(r"\b(?:из|по)\s+\S+\.\w+", text, re.I)
            or not re.search(r"\b(?:строк\w*|столб\w*|ячейк\w*|заголов\w*|колон\w*|[A-Z]\d+)\b", text, re.I)):
        return False
    if re.search(r"\b(?:по информации|используй|заполни|перенеси|ранее|выше|наш\w*|текущ\w*|"
                 r"последн\w*|прошл\w*|на основани\w*|на основе|согласно|входящ\w*|поручен\w*|сегодня|используя|отчет\w*|отчёт\w*|факт\w*|содержим\w*)\b", text, re.I):
        return False
    if any(m["role"] != "system" for m in messages[:start]):
        # A follow-up must clearly identify a new output and supply literal values.
        if (not re.search(r"\S+\.(xlsx|docx)\b", text, re.I)
                or re.search(r"\b(?:его|того|эти\w*|так\w* же|снова|из \w+\.)\b", text, re.I)):
            return False
    excel = match[1].lower() in ("excel", "xlsx")
    if re.search(r"\b(?:word|docx)\b" if excel else r"\b(?:excel|xlsx)\b", text, re.I):
        return False
    ext = "xlsx" if excel else "docx"
    create, edit = "docs_create_" + ext, "docs_edit_" + ext
    names = _tools(request)
    if not {create, edit, "docs_inspect_document", "execute", "subagent", "question"} <= names:
        return False
    # Keep discovery available until a local file was actually verified.
    verified = False
    allowed = {create, edit, "docs_inspect_document"}
    if len(turn) > 11 or len(turn) % 2 == 0:
        return False
    for i in range(1, len(turn), 2):
        calls = turn[i].get("tool_calls") or []
        result = turn[i + 1]
        if (turn[i]["role"] != "assistant" or len(calls) != 1 or calls[0]["function"]["name"] not in allowed
                or result["role"] != "tool" or result.get("tool_call_id") != calls[0]["id"]
                or not isinstance(result.get("content"), str)
                or re.search(r'(?i)exception|error:|"isError"\s*:\s*true|'
                             r'"(?:ok|valid|committed|contentVerified)"\s*:\s*false', result["content"])):
            return False
        if calls[0]["function"]["name"] == create:
            verified = bool(re.search(r'"contentVerified"\s*:\s*true', result["content"], re.I)
                            and re.search(r'"valid"\s*:\s*true', result["content"], re.I))
    if verified:
        # The download receipt already points at the output. No second workspace search.
        request["tools"] = [t for t in request["tools"] if t["function"]["name"] not in
                            {"execute", "read", "glob", "grep", "skill", "subagent", create}]
    if excel:
        instruction = (
            'Для новой книги вызывай docs_create_xlsx сразу. sheetName, rows из строк, hasHeader=true для заголовков, без них false, '
            'numericColumns с 1 для количеств. hasHeader=true уже делает заголовки жирными. В setCell не передавай bold и стили. Если нужны формулы, '
            'создай основу один раз с пустыми строковыми ячейками формул, затем сразу docs_edit_xlsx '
            'в итоговый outputPath. Новый единственный лист имеет sheetId 1, инспекция не нужна. '
            'planJson одной строкой JSON с массивом операций вида '
            '[{"op":"setCell","target":{"sheetId":1,"address":"C2"},"formula":"A2*B2"}]. '
            'Если формулы не нужны, сразу создавай файл с финальным именем.'
        )
    else:
        instruction = (
            'Сразу docs_create_docx. Порядок: title, paragraphs, tables. Если требуется таблица перед '
            'жирным итогом, создай основу с title и paragraphs из строк с итогом, БЕЗ tables. '
            'Один docs_inspect_document для paraId итога, затем один docs_edit_docx с итоговым outputPath '
            'и planJson одной строкой JSON по образцу (подставь данные и фактический ID): '
            '[{"op":"format","target":{"paraId":"ID"},"bold":true,"mode":"Direct"},'
            '{"op":"insertTable","target":{"paraId":"ID"},"position":"Before",'
            '"table":{"headers":["A","B"],"rows":[["X","1"]]},"mode":"Direct"}]. '
            'Для обычной таблицы без текста после неё достаточно одного создания с tables.'
        )
    if len(turn) == 1:
        # Output folders outlive one conversation. A turn index collides across chats.
        draft = "base" + secrets.token_hex(6)
        instruction += (
            f" Если последует edit, в первом create укажи path=output/{draft}." + ext
            + ", а имя из запроса оставь свободным для outputPath правки. Никогда не редактируй в тот же path."
        )
    else:
        instruction += (
            " Результаты предыдущих шагов уже в истории. Повторно создавать файл нельзя. "
            "Если edit успешен, сразу закончи и укажи его outputPath. Не перечитывай для проверки."
        )
    request["messages"] = [*messages[:-len(turn)], {
        "role": "system", "content": "Если нужны внешние данные, сначала получи их или уточни. "
        "Следующий способ только для создания с нуля по явным значениям. " + instruction
        + " Прикрепление к чату выполнит HUB сам по download. Не вызывай execute для выдачи файла. "
        "Не ищи навыки и не создавай пробных версий. "
        "Сохрани заданное имя и регистр. При успешной проверке верни только готовый файл.",
    }, *turn]
    return True


def prepare_turn(request: dict, alias: str, effort: str | None, *, model_options: dict | None = None) -> str | None:
    """Choose an auto profile for a new request and its first complete file batch."""
    if alias != "auto" or effort != "max" or request.get("tool_choice") not in (None, "auto"):
        return effort
    messages = request["messages"]
    if _prepare_new_office(request) or _prepare_inventory_read(request):
        if model_options is not None:
            model_options["disable_thinking"] = True
        return None
    if messages and messages[-1]["role"] == "tool":
        if {"execute", "subagent", "docs_read_document"}.issubset(_tools(request)) and _complete_document_batch(messages):
            request["tools"] = [t for t in request["tools"] if t["function"]["name"] != "subagent"]
        return effort
    if (not messages or messages[-1]["role"] != "user"
            or any(item["role"] != "system" for item in messages[:-1])):
        return effort
    text = messages[-1].get("content")
    if not isinstance(text, str) or not text.strip():
        return effort
    names = _tools(request)
    if not {"execute", "subagent"}.issubset(names):
        return effort
    text = text.strip()
    if len(text) <= 64 and _SIMPLE.fullmatch(text):
        request.pop("tools")
        request.pop("tool_choice", None)
        return None

    if len(text) > 4096 or _DELEGATION.search(text):
        return effort
    files = "docs_read_document" in names and bool(_DOCUMENT.search(text))
    lookup = not files and _single_lookup(text, names)
    if files:
        # Keep execute available for dynamic discovery. Only the initial decision
        # is local. Never splice a user's file names into the system message.
        request["messages"] = [*messages[:-1], {
            "role": "system",
            "content": (
                "На первом шаге работай сам. Если нужно сверить перечисленные документы, "
                "вызови docs_read_document для всех известных путей в одном сообщении. "
                "Не ищи исполнителей через execute. Для шаблона используй docs_inspect_template. "
                "После получения данных оцени, нужна ли помощь с оставшейся работой."
            ),
        }, messages[-1]]
    if files or lookup:
        request["tools"] = [
            tool for tool in request["tools"]
            if tool["function"]["name"] != "subagent"
            and not (lookup and _defer_for_lookup(tool["function"]["name"]))
        ]
    return None if lookup else effort
