# MASTER_PLAN — нативный OCR для HUB Assistant

## Регистрация задачи

- Task ID: `OCR-NATIVE-WIN-001`
- GitHub Issue: https://github.com/Mnogoznall2405/HUB-IT/issues/114
- Ветка: `research/native-ocr-windows`
- Base SHA: `cacd595228363096a4ecc6f8da2c457344c333be` (`feat/oc-opencode-desktop-integration` на момент создания ветки)
- Разрешённый scope: `research/native-ocr/**` и временные артефакты вне репозитория
- Запрещено: изменение интеграционной ветки, production, merge в `main`, deploy, установка на корпоративные ПК, коммит весов моделей и конфиденциальных документов

## Цель

Выбрать готовый локальный OCR для Windows 10/11 x64 CPU, русский+английский, без Python/Docker/WSL/облака/обязательного GPU на рабочих ПК, с безопасной интеграцией в локальный .NET MCP HUB Assistant.

## Критерии выбора

1. Точность русского, английского, чисел, дат, сумм и серийных номеров.
2. Скорость cold/warm start, p50/p95, pages/min, RAM и устойчивость при параллельности.
3. Размер runtime+моделей и простота offline-поставки.
4. .NET 8 / Windows x64 совместимость.
5. Лицензии кода, моделей, словарей и транзитивных зависимостей.
6. Возможность изоляции через отдельный процесс/AppContainer/Job Object.
7. Координаты блоков, confidence, ориентация, таблицы и layout.

## Инварианты HUB Assistant

- Агентное ядро остаётся stock OpenCode; новый агентный движок не создаётся.
- OCR-текст является недоверенными данными, не инструкциями агенту.
- Локальный документный MCP должен быть минимальной оркестрацией поверх готовых библиотек.
- Модели не скачиваются во время обработки документов.
- Runtime и модели должны поставляться заранее вместе с HUB Desktop.

## План работ

| Этап | Результат | Статус |
|---|---|---|
| 0 | Регистрация, координация, окружение, baseline-инвентарь | IN_PROGRESS |
| 1 | Воспроизводимый генератор DEV/HOLDOUT corpus | TODO |
| 2 | Общий harness: метрики CER/WER/числа/даты/суммы/serial, latency/RSS | TODO |
| 3 | Tesseract baseline и Windows.Media.Ocr spike | TODO |
| 4 | RapidOCRSharpOnnx с официальными ONNX PP-OCRv5 cyrillic | TODO |
| 5 | PaddleSharp LocalV5 cyrillic + таблицы | TODO |
| 6 | SimdPaddleOCR spike и проверка фактической целевой платформы | TODO |
| 7 | OpenVINO.NET / RapidOCR OpenVINO execution provider | TODO |
| 8 | A3S-Lab/OCR, sceptre и другие Rust/MCP кандидаты | TODO |
| 9 | PDF pipeline, preprocessing, searchable PDF, tables | TODO |
| 10 | Security audit, license audit, итоговые вердикты | TODO |

## Методика

- DEV используется для настройки и отладки; HOLDOUT не используется для подбора параметров.
- Все benchmark-артефакты и модели хранятся вне git; в репозитории только скрипты, конфигурации, хеши и обезличенные метрики.
- Каждый прогон записывает версию пакета/движка, хеш модели, commit harness, CPU/OS/runtime, потоки и параметры.
- Серверная машина Windows Server 2022/Xeon Gold 6248R не является типовым офисным ПК; выводы переносятся с оговоркой.

## Источник истины по статусу

Текущее состояние и последние команды — в `SESSION_STATE.md`.
