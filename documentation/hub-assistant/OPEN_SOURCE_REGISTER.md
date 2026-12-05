# Реестр open-source компонентов

| Компонент | Назначение | Лицензия | Где | Статус |
|---|---|---|---|---|
| OpenCode v2.4.2 (`fc31a485`) | агентное ядро и GUI | MIT | AppContainer / iframe | ИСПОЛЬЗУЕТСЯ |
| Bun 1.4.4 | runtime | MIT | AppContainer | ИСПОЛЬЗУЕТСЯ |
| OpenWork (`packages/workbook`, паттерны вложений) | идеи preview-first, detectOfficeKind, safe-URL | MIT (вне `ee/`) | заимствование паттернов | КАНДИДАТ |
| Open XML SDK | DOCX/XLSX/PPTX низкоуровнево | MIT | Hub.AgentTools | КАНДИДАТ (основной) |
| ClosedXML | Excel чтение/запись/сортировка/фильтры/группировка | MIT | Hub.AgentTools | КАНДИДАТ (основной) |
| ShapeCrawler | PowerPoint | MIT | Hub.AgentTools | КАНДИДАТ |
| Docxodus (WmlComparer) | сравнение DOCX → redline | MIT | Hub.AgentTools | КАНДИДАТ |
| OfficeAgent.NET | plan-validate-apply правки по шаблонам | MIT | Hub.AgentTools | ИССЛЕДОВАТЬ (.NET 10, молодой) |
| PdfPig | текст PDF с координатами, ссылки на страницы | Apache-2.0 | Hub.AgentTools | КАНДИДАТ |
| PDFtoImage (PDFium) | рендер страниц для OCR/превью | Apache-2.0 / BSD | Hub.AgentTools | КАНДИДАТ |
| PDFsharp | merge/split/создание PDF | MIT | Hub.AgentTools | КАНДИДАТ |
| Windows.Media.Ocr | OCR (русский) | ОС | broker | КАНДИДАТ |
| officeparser / unpdf | извлечение текста в песочнице | MIT | AppContainer | КАНДИДАТ (fallback) |
| tesseract.js (rus) | OCR fallback в песочнице | Apache-2.0 | AppContainer | РЕЗЕРВ |

Исключены: ONLYOFFICE Document Builder (AGPL + водяной знак; используем существующий ONLYOFFICE сервер только для просмотра), iText (AGPL), Python-MCP (haris-musa excel-mcp, Word/PDF MCP на Python) — нарушают требование «без обязательного Python», SheetJS Pro (коммерческий).
Перед добавлением зависимости: версия опубликована ≥ 7 дней назад, проверка лицензии и .NET 8 совместимости.
