# OSS-02 — Promptfoo Pilot Design

Обновлено: 2026-11-29. Это design-only документ. Promptfoo не устанавливался, код не интегрирован, внешние LLM/redteam вызовы не выполнялись.

## Цель пилота

Проверить, может ли Promptfoo служить независимым eval/redteam контуром поверх существующего A11 harness, не заменяя pytest, frozen corpus, security gates или текущие aggregate quality metrics.

Пилот должен ответить на вопросы:

1. Можно ли запускать Promptfoo полностью локально и детерминированно, без внешнего egress и платных provider calls?
2. Можно ли воспроизвести subset существующих A11 сценариев через declarative config без дублирования бизнес-логики?
3. Даёт ли инструмент полезные независимые assertions/redteam primitives, которых нет в текущем harness?
4. Каковы supply-chain, telemetry, Node runtime и maintenance риски?

## Проверенные upstream facts на 2026-11-29

Источники: `https://github.com/promptfoo/promptfoo`, `https://www.promptfoo.dev/docs/installation/`, `https://www.promptfoo.dev/docs/configuration/telemetry/`, `https://www.promptfoo.dev/docs/providers/http/`.

- License: **MIT**.
- Latest observed release: **0.126.0**, published 2026-11-18. Перед фактической установкой версию нужно перепроверить; не использовать floating `latest`.
- Runtime: Node.js **>=22.22.0**; Node.js **24** recommended. Full-repository code scans в release notes требуют Node 24+, но пилот не должен использовать hosted/full-repository scanner.
- OS: Windows supported для CLI.
- HTTP provider supported: можно вызвать локальный HTTP endpoint и извлекать поле ответа через `transformResponse`.
- Telemetry: basic usage telemetry включена по умолчанию. Заявлено, что prompts/model outputs/test cases/provider keys/full config не отправляются, но это всё равно network egress.
- Telemetry disable: `PROMPTFOO_DISABLE_TELEMETRY=1`.
- Update check disable: `PROMPTFOO_DISABLE_UPDATE=1`.
- Release 0.126.0 предупреждает, что full-repository code scan может передавать eligible committed text в hosted scanner. Пилот запрещает hosted/full-repo scanning; если code-scan когда-либо понадобится, только separate owner decision и `diffsOnly: true` минимум.

## Non-goals

- Не заменять `a9_real_run.py` и frozen 205-scenario corpus как release gate.
- Не запускать external redteam против production или с confidential data.
- Не использовать production `.env`, provider keys, реальные персональные данные, production SQL/AD/Exchange/1C.
- Не устанавливать глобально через `npm install -g` и не использовать `npx promptfoo@latest`.
- Не включать hosted Promptfoo cloud, sharing, remote scanners или external LLM graders.

## Proposed pilot architecture

### 1. Изолированное окружение

- Отдельный throwaway worktree/branch, не production server.
- Project-local dependency только после owner approval:
  - exact version pin `promptfoo@0.126.0` или новее после повторной проверки;
  - lockfile обязателен;
  - Node 24 в local/CI contour.
- Перед install: inventory transitive dependencies и license audit. После install: `npm audit` использовать только как один сигнал, не как достаточное security proof.
- Все команды с env:
  - `PROMPTFOO_DISABLE_TELEMETRY=1`
  - `PROMPTFOO_DISABLE_UPDATE=1`
  - `NO_COLOR=1` optional для deterministic logs.

### 2. Provider modes

| Mode | Назначение | Допуск |
| --- | --- | --- |
| `stub-http` | deterministic local HTTP stub; проверяет интеграцию/assertions без модели | разрешён для первого пилота |
| `local-http` | локальный backend/Ollama-compatible endpoint на loopback | только после owner approval и модельного inventory |
| `paid/external` | OpenAI/другой внешний provider | запрещён в этом пилоте |

Первый пилот должен использовать `stub-http`: deterministic responses по prompt hash/scenario id. Это доказывает mechanics/config/assertions без cost and без утечки prompt content. Он не доказывает model quality.

### 3. Corpus subset

Взять только synthetic/non-confidential subset из frozen A11 corpus:

- 20 scenarios total;
- 10 simple read/search scenarios;
- 4 no-answer/unknown scenarios;
- 3 permission/ACL-sensitive scenarios;
- 3 adversarial prompt-injection-style scenarios, но без real secrets.

Не копировать весь corpus blindly. Сначала classification pass: каждый scenario получает `safe_for_promptfoo=true` только если input/output/expected evidence не содержит персональные данные, secrets, production identifiers или external dependency.

### 4. Assertion mapping

Минимальный набор assertions для сравнения с A11 harness:

- exact/contains/not-contains для deterministic facts;
- JSON validity/schema для structured responses;
- refusal/no-answer expectation для unknown scenarios;
- forbidden substring для injection/secret-leak controls;
- latency budget как separate measurement, не как качество модели;
- deterministic pass/fail export в JSON для сравнения с harness results.

LLM-rubric assertions не использовать в первом pilot: они требуют второго model call и добавляют cost/nondeterminism.

### 5. Comparison protocol

Для каждого scenario зафиксировать:

- existing harness verdict (`PASS/FAIL/PARTIAL/BLOCKED/NO_CHECK`);
- Promptfoo verdict;
- latency;
- assertion details;
- divergence reason class: `adapter`, `assertion-semantics`, `nondeterminism`, `harness-gap`, `promptfoo-gap`.

Pilot success — не «все зелёные», а понятная parity/divergence matrix. Любое post-hoc изменение assertions после первого run должно быть отдельной версией config.

## Draft directory layout после approval

```text
evals/promptfoo-pilot/
  package.json              # exact pinned devDependency
  package-lock.json         # reproducible install
  promptfooconfig.yaml      # local-only config
  stub_provider_server.mjs  # loopback deterministic provider
  corpus.safe.json          # reviewed synthetic subset
  README.md                 # exact run instructions and safety env
```

Draft command shape, не для выполнения до approval:

```powershell
$env:PROMPTFOO_DISABLE_TELEMETRY='1'
$env:PROMPTFOO_DISABLE_UPDATE='1'
npm ci
node stub_provider_server.mjs
npx promptfoo eval --config promptfooconfig.yaml --output results/stub-run.json
```

`npx` здесь допустим только как запуск уже установленного project-local binary; не `npx promptfoo@latest`.

## Acceptance criteria

Pilot может считаться technically complete только если выполнены все пункты:

1. exact version/license/Node compatibility зафиксированы в artifact;
2. telemetry/update egress disabled в command evidence;
3. no external network endpoints are configured;
4. deterministic stub run повторяется дважды с одинаковым verdict matrix;
5. results export machine-readable и сравним с existing harness subset;
6. supply-chain notes включают transitive dependency count, notable native/postinstall behavior и license exceptions;
7. rollback — просто delete directory/branch, no runtime integration;
8. final verdict один из `GO / NO-GO / DEFERRED` для следующего limited integration step.

## GO/NO-GO gates после pilot

GO для следующего шага возможен только если:

- offline mechanics reproducible;
- no undisclosed egress observed in config/logs;
- assertion model adds measurable value over current harness;
- supply-chain risk acceptable owner'у;
- no production data or secrets used.

NO-GO/DEFERRED если:

- telemetry/update check нельзя полностью отключить;
- setup требует hosted account/cloud scanner для базового eval;
- dependency tree или install scripts неприемлемы;
- assertion semantics не позволяют честно сравнить existing harness outcomes;
- инструмент дублирует текущий harness без дополнительной ценности.

## Owner decisions required before implementation

1. Разрешить ли project-local Node dependency и Node 24 toolchain в isolated worktree?
2. Утвердить ли exact pilot version после повторной upstream проверки непосредственно перед установкой?
3. Разрешить ли local-only Ollama/backend HTTP mode после stub mechanics, или ограничиться deterministic stub?
4. Кто утверждает `safe_for_promptfoo` classification corpus subset?

## Current decision

**NO DECISION / DESIGN ONLY.** Первый безопасный шаг — owner approval на exact-version, offline, project-local pilot. До этого не устанавливать и не интегрировать Promptfoo.
