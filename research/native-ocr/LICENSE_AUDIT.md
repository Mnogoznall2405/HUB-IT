# LICENSE_AUDIT

Черновой реестр. Каждая строка должна быть подтверждена первоисточником перед финальной рекомендацией.

| Компонент | Предварительная лицензия | Риск/проверка |
|---|---|---|
| Tesseract | Apache-2.0 | Подтвердить лицензии tessdata и установщика |
| Windows.Media.Ocr | Windows OS component | Не redistributable модель; зависит от лицензии/образа Windows и language capabilities |
| RapidOCRSharpOnnx | Apache-2.0 | Проверить transitive OpenCvSharp5, ONNX Runtime, SkiaSharp |
| PaddleSharp | Apache-2.0 | Проверить PaddleInference runtime и модели/словари |
| SimdPaddleOCR | Apache-2.0 | Проверить embedded models и словари |
| OpenVINO | Apache-2.0 | Проверить runtime redistribution terms |
| PaddleOCR models | Apache-2.0 по карточкам | Не считать лицензию кода автоматически лицензией весов; сохранить ссылки/хеши |
| RapidOCRCSharp + Emgu.CV | Apache-2.0 + GPL/commercial risk | Вероятный REJECT для закрытого корпоративного распространения |
| sceptre | заявлено MIT + Apache-2.0 | Проверить лицензии EasyOCR-derived weights |
| PDFium/PDFtoImage | BSD/Apache/MIT family | Проверить конкретный redistribution package |
| PDFsharp | MIT до 6.2.x | Не поднимать до AGPL-линейки без отдельного решения |

## Дополнительные факты 2026-12-01

- PaddleSharp верхнеуровнево Apache-2.0, но `Sdcb.PaddleInference.runtime.win64.mkl` включает Intel MKL/oneDNN native binaries. MKL обычно распространяется по Intel Simplified Software License с redistribution rights; требуется сохранить exact license files из NuGet/native package в installer notices и отдельно проверить transitive components перед production.
- Для старых/AMD CPU у PaddleSharp есть альтернативные runtime `openblas` и `openblas-noavx`; их нельзя считать эквивалентными по производительности без отдельного benchmark. Это также лицензионно/дистрибутивно отличается от MKL-сборки.
- RapidOCRSharpOnnx embedded `ppocrv6_dict` фактически не содержит кириллических букв (`А/а` отсутствуют), поэтому существующая упаковка словарей не покрывает Russian OCR даже при успешной загрузке модели.


## Частотные словари wordlists (en.txt / ru.txt) — UNRESOLVED, требует решения

Факты по содержимому (проверено 2026-12-03):
- n.txt начинается с 	he 23135851162 — точное совпадение с count_1w.txt Питера Норвига
  (производное Google Web 1T corpus). Явная лицензия на файле Норвига отсутствует; исходный
  корпус Google распространялся для research use. Статус: **provenance не подтверждён,
  лицензионный риск для коммерческого redistribution НЕ снят**.
- 
u.txt — частотный список формата слово count (~8.2MB), источник не установлен.
  Кандидаты: OpenCorpora frequency dumps, ruscorpora, wordfreq package. Статус: неизвестно.

wordlist.bin — производный артефакт от этих файлов: наследует их лицензионный статус,
отдельной лицензии не имеет.

Рекомендация для production sign-off (не блокирует research, блокирует release):
1. Установить фактический источник обоих файлов (git history интеграционного репо,
   изначальный план v7-wordlist эксперимента).
2. Если provenance не подтверждается — заменить на явно лицензированные данные:
   кандидат wordfreq package (MIT), либо самостоятельная частотная статистика по
   корпусам с ясной лицензией (Wikipedia dumps CC-BY-SA с attribution, OpenCorpora CC-BY-SA).
   CC-BY-SA для производного словаря требует оценки share-alike implications.
3. Регенерация wordlist.bin из заменённых источников полностью автоматизирована
   (bench/gen_wordlist_bin.py, детерминированная сборка, верифицировано по SHA256).
