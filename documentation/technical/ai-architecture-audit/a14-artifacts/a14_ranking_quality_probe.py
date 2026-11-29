"""Predeclared ranking-quality probe for A14 PostgreSQL FTS ranker selection.

Uses a tiny disposable schema with crafted synthetic rows. The expectations are
part of the probe contract and are not adjusted after execution.
"""
from __future__ import annotations

import json
import os
import time
import uuid
from pathlib import Path
from urllib.parse import urlparse

import psycopg

URL = str(os.getenv("AI_RUN_TEST_DATABASE_URL") or "").strip()
if not URL.startswith(("postgresql://", "postgresql+")):
    raise SystemExit("AI_RUN_TEST_DATABASE_URL is required")
if urlparse(URL).hostname not in {"127.0.0.1", "localhost"}:
    raise SystemExit("refusing non-local PostgreSQL host")
ADMIN_URL = URL.replace("postgresql+psycopg://", "postgresql://", 1)
SCHEMA = "a14ranktest" + uuid.uuid4().hex[:10]

def padded(text: str, target: int = 700) -> str:
    filler = " Служебное примечание без ключевых слов запроса."
    return (text + filler * ((target // len(filler)) + 2))[:target]


ROWS = [
    (
        "title-equal-length",
        "Настройка сетевого диска",
        padded("Проверьте права доступа перед подключением сетевого диска."),
    ),
    (
        "body-equal-length",
        "Инструкция поддержки",
        padded("В разделе описаны настройка сетевого диска и права доступа. " * 3),
    ),
    (
        "title-concise",
        "Настройка сетевого диска",
        "Проверьте права доступа перед подключением сетевого диска.",
    ),
    (
        "body-repetitive",
        "Общая инструкция поддержки",
        ("Сетевой диск и права доступа. " * 18) + "Дополнительный технический журнал без отношения к настройке.",
    ),
    (
        "body-scattered",
        "Справочник инфраструктуры",
        "Сетевой ресурс описан отдельно. " + ("Служебный текст. " * 30) + "Диск архивирован. " + ("Служебный текст. " * 30) + "Права доступа описаны в другом разделе.",
    ),
    (
        "mail-proximate",
        "Почтовый инцидент",
        "После переезда возник сбой синхронизации почты; проверьте профиль и очередь отправки.",
    ),
    (
        "mail-frequency-scattered",
        "Журнал администратора",
        ("Сбой. " + "Служебный текст. " * 8 + "Почта. " + "Служебный текст. " * 8 + "Синхронизация. " + "Служебный текст. " * 8 + "Переезд. ") * 4,
    ),
    (
        "coverage-complete-once",
        "Восстановление общей папки",
        "Проверьте сервер, сеть, права, журнал и доступ перед восстановлением общей папки.",
    ),
    (
        "coverage-partial-repeat",
        "Сетевой журнал",
        ("Проверьте сервер и сеть. " * 16) + "Доступ пользователя обсуждается косвенно.",
    ),
]

CASES = [
    {
        "name": "title_match_beats_equal_length_body_repetition",
        "query": "настройка сетевого диска права доступа",
        "tsquery": "настройка & сетевой & диск & права & доступа",
        "candidate_ids": ["title-equal-length", "body-equal-length"],
        "expected_top1": "title-equal-length",
        "principle": "title/topic match must beat body-only repetition when document length is controlled",
    },
    {
        "name": "title_exact_beats_body_repetition",
        "query": "настройка сетевого диска права доступа",
        "tsquery": "настройка & сетевой & диск & права & доступа",
        "candidate_ids": ["title-concise", "body-repetitive", "body-scattered"],
        "expected_top1": "title-concise",
        "principle": "concise title/topic match must beat body-only repetition",
    },
    {
        "name": "proximity_beats_scattered_frequency",
        "query": "сбой синхронизации почты после переезда",
        "tsquery": "сбой & синхронизация & почта & переезд",
        "candidate_ids": ["mail-proximate", "mail-frequency-scattered"],
        "expected_top1": "mail-proximate",
        "principle": "proximate multi-term answer must beat scattered repeated keyword stuffing",
    },
    {
        "name": "coverage_once_beats_partial_repetition",
        "query": "проверить сервер сеть права журнал доступ",
        "tsquery": "(проверить & сервер & сеть & права) | (проверить & сервер & сеть & журнал) | (проверить & сервер & сеть & доступ) | (проверить & сервер & права & журнал) | (проверить & сервер & права & доступ) | (проверить & сервер & журнал & доступ) | (проверить & сеть & права & журнал) | (проверить & сеть & права & доступ) | (проверить & сеть & журнал & доступ) | (проверить & права & журнал & доступ) | (сервер & сеть & права & журнал) | (сервер & сеть & права & доступ) | (сервер & сеть & журнал & доступ) | (сервер & права & журнал & доступ) | (сеть & права & журнал & доступ)",
        "candidate_ids": ["coverage-complete-once", "coverage-partial-repeat"],
        "expected_top1": "coverage-complete-once",
        "principle": "broader query-term coverage must beat repeated partial coverage",
    },
]

RANKERS = {
    "ts_rank_plain": "ts_rank(v.plain_vector, q.tsquery)",
    "ts_rank_norm1": "ts_rank(v.plain_vector, q.tsquery, 1)",
    "ts_rank_norm2": "ts_rank(v.plain_vector, q.tsquery, 2)",
    "ts_rank_norm32": "ts_rank(v.plain_vector, q.tsquery, 32)",
    "ts_rank_cd_plain": "ts_rank_cd(v.plain_vector, q.tsquery)",
    "ts_rank_cd_norm1": "ts_rank_cd(v.plain_vector, q.tsquery, 1)",
    "ts_rank_weighted": "ts_rank(v.weighted_vector, q.tsquery)",
    "ts_rank_weighted_norm1": "ts_rank(v.weighted_vector, q.tsquery, 1)",
    "ts_rank_weighted_norm2": "ts_rank(v.weighted_vector, q.tsquery, 2)",
    "ts_rank_weighted_norm32": "ts_rank(v.weighted_vector, q.tsquery, 32)",
    "ts_rank_weighted_w2_norm1": "ts_rank('{0.1,0.2,0.2,0.2}'::real[], v.weighted_vector, q.tsquery, 1)",
    "ts_rank_weighted_w4_norm1": "ts_rank('{0.1,0.2,0.3,0.4}'::real[], v.weighted_vector, q.tsquery, 1)",
    "ts_rank_cd_weighted": "ts_rank_cd(v.weighted_vector, q.tsquery)",
}


def main() -> int:
    started = time.perf_counter()
    result = {
        "schema": SCHEMA,
        "cases": CASES,
        "rankers": list(RANKERS),
        "limits": [
            "tiny crafted corpus isolates ranking semantics only",
            "does not measure production recall, latency, or corpus distribution",
        ],
    }
    with psycopg.connect(ADMIN_URL, autocommit=True) as conn:
        conn.execute(f'CREATE SCHEMA "{SCHEMA}"')
        try:
            conn.execute(f"""
                CREATE TABLE "{SCHEMA}".rows (
                    id text PRIMARY KEY,
                    title text NOT NULL,
                    content text NOT NULL,
                    plain_vector tsvector GENERATED ALWAYS AS (to_tsvector('russian', title || ' ' || content)) STORED,
                    weighted_vector tsvector GENERATED ALWAYS AS (
                        setweight(to_tsvector('russian', title), 'A') ||
                        setweight(to_tsvector('russian', content), 'D')
                    ) STORED
                )
            """)
            with conn.cursor() as cur:
                cur.executemany(
                    f'INSERT INTO "{SCHEMA}".rows(id,title,content) VALUES (%s,%s,%s)',
                    ROWS,
                )
            outcomes = {}
            for case in CASES:
                select_rankers = ",\n".join(f"{expression} AS {name}" for name, expression in RANKERS.items())
                sql = f"""
                    SELECT v.id, {select_rankers}
                    FROM "{SCHEMA}".rows v
                    CROSS JOIN (SELECT to_tsquery('russian', %s) AS tsquery) q
                    WHERE v.plain_vector @@ q.tsquery
                """
                rows = conn.execute(sql, (case["tsquery"],)).fetchall()
                columns = ["id", *RANKERS.keys()]
                by_ranker = {}
                for ranker_index, ranker in enumerate(RANKERS, start=1):
                    ordered = sorted(
                        ((str(row[0]), float(row[ranker_index] or 0.0)) for row in rows if str(row[0]) in case["candidate_ids"]),
                        key=lambda item: item[1],
                        reverse=True,
                    )
                    by_ranker[ranker] = {
                        "ordered_ids": [item[0] for item in ordered],
                        "scores": {item[0]: round(item[1], 8) for item in ordered},
                        "top1": ordered[0][0] if ordered else None,
                        "expected_top1": case["expected_top1"],
                        "pass": bool(ordered and ordered[0][0] == case["expected_top1"]),
                        "matched_candidates": len(ordered),
                    }
                outcomes[case["name"]] = by_ranker
            result["outcomes"] = outcomes
            result["summary"] = {
                ranker: {
                    "passed": sum(1 for case in outcomes.values() if case[ranker]["pass"]),
                    "total": len(CASES),
                }
                for ranker in RANKERS
            }
            result["elapsed_sec"] = round(time.perf_counter() - started, 3)
        finally:
            conn.execute(f'DROP SCHEMA IF EXISTS "{SCHEMA}" CASCADE')

    out = Path(__file__).with_name("a14_ranking_quality_probe_result.json")
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result["summary"], ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
