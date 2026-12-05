# BENCHMARKS — воспроизводимость

## Среда фиксируется для каждого прогона

- CPU, ядра/потоки, RAM, OS build.
- .NET/runtime, версии пакетов, версии моделей и SHA256.
- Количество потоков, параметры движка, DPI, preprocessing.
- Режим cold/warm, число страниц, concurrency.

## Обязательные метрики

- CER/WER overall, Russian, English.
- Accuracy чисел, дат, денежных сумм, серийных номеров.
- Порядок чтения и многостолбцовые документы.
- Координаты блоков и confidence coverage.
- p50/p95 latency, pages/min, peak RSS, CPU utilization.
- Cold start, warm start, cancellation, memory release, long-run stability.
- Размер модели, runtime и полного дистрибутива.

## Хранение артефактов

Крупные изображения, модели и сырые результаты не коммитятся. Они генерируются в artifact root вне репозитория. В git фиксируются только скрипты, конфигурации, manifest/hashes и агрегированные отчёты.

Пока локальные измерения не выполнены.
