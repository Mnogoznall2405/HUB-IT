# Сравнение архитектур и выбор (директива §15)

Дата: 2026-11-30. Входы: транспортная оценка 7207b907, ревизия компонентов (research/component-revision.md), smoke-эксперимент Stage A (research/stage-a-smoke-report.md), B-09 root-cause (коммит `c4230268`).

## Варианты

- **V1 — текущая:** патченный GUI + многослойный postMessage/bridge + полный pipe broker + два валидатора + init.config со скрытыми merge.
- **V2 — чистый stock:** stock runtime + stock GUI по HTTP на loopback без mediation.
- **V3 — минимальная mediation (выбранная):** stock runtime и stock agent loop; сервер генерирует штатный `opencode.json` (provider/модели/permissions/policies/agents/MCP); изоляция AppContainer и exact-egress сохранены; broker утоньшается до однозадачного mediated транспорта с projection; GUI — stock с максимум 3–4 маленькими патчами opaque-origin либо virtual-host без патчей.

## Матрица критериев §15

| Критерий | V1 текущая | V2 чистый stock | V3 минимальная mediation |
|---|---|---|---|
| Изменённые upstream-файлы | 10 патчей, 9 файлов GUI + shim | 0 | 0–4 маленьких (0001/0002/0003/0005 или ни одного при virtual-host) + аддитивный shim (1 новый файл) |
| Количество патчей | 10 GUI + 1 shim, часть инвазивна | 0 | ≤4+1 аддитивный |
| Объём своего интеграционного кода | ~16 000 LOC | ~2 000–3 000 (только host glue), но небезопасно | ~7 000–9 400 LOC, из них ~2 600–3 000 — неизбежная OS-изоляция |
| Промежуточные слои | iframe bridge → React bridge → native bridge → pipe broker → shim → runtime (6) | WebView → server (1) | GUI → broker (virtual-host или тонкий bridge) → runtime (2–3) |
| Полнота функциональности OpenCode | Частично сломана (B-09, вечное busy исторически, gate-логика) | Полная | Полная — agent loop/MCP/Skills/Subagents штатные; smoke direct: 10/10 PASS |
| Безопасность | Границы правильные, но реализация избыточна; projection не завершён; ключ вне sandbox — да | **Неудовлетворительно**: один пароль = shell/fs/credential API; loopback не граница; ключи/грант в процессе runtime | Границы те же, что V1 (AppContainer без сети, exact-URI egress, инъекция гранта host'ом, ownership), но слой тоньше и завершён projection |
| Производительность | Лишние копирования/base64 на каждый chunk SSE | Эталон | Близко к эталону: тонкий streaming-прокси, копирование минимально |
| RAM/CPU | Не замерялось системно; лишние процессы-прослойки | RSS ~382 MB пик, CPU короткие всплески (замерено, stock v2.4.2) | Ожидаемо ≈ stock + один host-процесс broker (десятки MB) |
| Сложность обновления OpenCode | Высокая: 9 патченных файлов + gate-логика + двойные валидаторы | Нулевая | Низкая: shim аддитивен, GUI-патчи маленькие или отсутствуют; конфиг вне upstream |
| Совместимость с Windows | Доказана процессными тестами | Доказана smoke (v2.4.2 win x64) | Та же база + изоляция уже доказана |
| Надёжность | Низкая: B-09 вызван нашей инфраструктурой (TTFT-hold); сложность = поверхность отказов | Высокая для движка; низкая для продукта (нет контроля) | Выше V1: меньше своего кода на пути данных; B-09-подобные отказы устранены конструктивно (нет TTFT-hold, нет retry-петель) |
| Удобство разработки MCP | Через 2 валидатора и патчи — плохое | Штатное — отличное | Штатное: MCP объявляется в конфиге; корпоративный MCP — thin adapter над AiToolRegistry |

## Ключевые доказательства

1. Stock OpenCode + DeepSeek V4.1 Flash напрямую: 10/10 сообщений, стриминг, cancel — без единой модификации (stage-a-smoke-report, exp1).
2. Через assistant gateway: ходы 1–2 прошли; ходы 3+ упали на strict-схеме нашего gateway (`extra_forbidden` на reasoning-полях replay) — дефект нашего кода (B-11), не stock.
3. Подпись B-09 не воспроизвелась ни в одном stock-пути; root-cause — TTFT-hold в нашем gateway (исправлено `c4230268`).
4. Транспортная оценка: stock HTTP API as-is нельзя выставлять даже на loopback — shell/fs/credential/session-control за одним паролем; AppContainer без network caps не достигает loopback без machine-wide exemption. Mediation boundary обязательна, но pipe-shim уже аддитивен — upgrade-риск сосредоточен в GUI-патчах.
5. Stock v2.4.2 `opencode.json` нативно выражает permissions/policies/agents/MCP/провайдеров/subagent_depth — бо́льшая часть lockdown переезжает из кода в декларативный конфиг (кроме прямых HTTP API — только broker).

## Решение

**Выбрана V3 — минимальная mediation.** V2 отклонена по безопасности (не упростить, не нарушив требования). V1 не сохраняется: ценность её границ переносится в V3 с сокращением кода на 40–55% и устранением конструктивных причин B-09.

Порядок миграции (после закрытия Stage A/B):
1. B-11 фикс → scenario 1 через gateway end-to-end.
2. Серверная генерация stock-конфига из профиля ассистента (вместо init.config merge в shim).
3. Единый broker policy/projection слой вместо двух валидаторов; projection для config/provider/model/agent/event/form/permission.
4. Утоньшение shim/broker; удаление mock/diagnostics из production-сборки.
5. Проверка virtual-host stock GUI; при успехе — удаление hub-entry/hub-bridge/opencodeFrameBridge; иначе — тонкий forwarding.
6. Удаление патчей 0004/0006/0007/0008/0009/0010; остаются максимум 0001/0002/0003/0005.

## Ограничения решения

- Стоимость холодного старта сессии ~$0.11 (cache miss системного промпта) — учитывать в квотах; warm-сессии дешевле на порядок.
- Замеры RAM/CPU V3 в сборе — открытый пункт этапа D (тестовая станция).
- projection-слой пока не реализован — это главный оставшийся конструктивный риск утечки служебных данных в GUI.
