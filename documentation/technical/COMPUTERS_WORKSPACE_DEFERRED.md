# Отложенные фрагменты кластера «Компьютеры» (WIP, не вошли в интеграцию 2026-12-18)

Источник: preserve/worktree-20261217 (коммит cb6ac1a8). Эти фрагменты есть только в рабочем дереве
и НЕ были развёрнуты в проде — main содержит боевую версию бэкенда, которая их не включает.

## 1. Уточнение слияния хостов по физическим адаптерам — WEB-itinvent/backend/api/v1/inventory.py
wt-only фрагменты (~70 строк): _reported_adapter_keys, _matching_unbound_hardware,
группировка unbound-хостов с учётом alias_macs / hardware_hash / identity.
В main уже есть своя развитая логика merged_hosts/alias_macs — перед переносом нужен
семантический мёрдж, а не текстовый. Тест, проверяющий WIP-поведение:
tests/test_inventory_merge_card_hosts.py::test_unbound_same_serial_and_physical_adapter_selects_latest_with_alias
(падает без порта — ожидаемо).

## 2. Остатки inventory_store.py (31 строка) и inventory_runtime.py (4 строки)
Мелкие wt-only фрагменты, main ушёл вперёд (608/26 строк). Требуют точечного разбора.

## 3. Тест tests/test_inventory_merge_card_hosts.py целиком
Привязан к WIP-фиче п.1 — переносить вместе с ней.

Всё остальное из кластера перенесено интеграционным коммитом или уже присутствует в main.
