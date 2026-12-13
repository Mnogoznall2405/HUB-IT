"""Check serial ambiguity and confirmation through the isolated chat and inventory stack."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from backend.json_db.manager import JSONDataManager
from test_e2e_ai_draft_reliability import actions, agent, call, maintenance


@pytest.mark.parametrize("lookup", [
    call("itinvent.equipment.search", query="WORK-72"),
    call("itinvent.entity.resolve", entity="equipment", query="WORK-72"),
])
@pytest.mark.parametrize("serial, hardware_serial", [("WORK-72", None), (None, "WORK-72")])
def test_serial_duplicate_without_inventory_number_blocks_work_draft(
    agent, maintenance, lookup, serial, hardware_serial,
):
    with maintenance.inventory.get_connection() as db:
        db.execute(
            "INSERT INTO ITEMS (ID, INV_NO, SERIAL_NO, HW_SERIAL_NO, CI_TYPE) VALUES (73, NULL, ?, ?, 1)",
            (serial, hardware_serial),
        )

    # The model picks the numbered printer, but the user only supplied the shared serial.
    agent.steps.append({"tool_calls": [lookup, maintenance.work]})
    result = agent.request("Найди принтер WORK-72 и зарегистрируй замену картриджа TN-54")

    assert result["tool_traces"][0]["result_count"] == 2
    assert not actions(agent)
    assert "уточните" in result["answer_markdown"].lower()


def test_exact_serial_despite_partial_match_and_parallel_confirmations(agent, maintenance, tmp_path, monkeypatch):
    journal = JSONDataManager(data_dir=tmp_path / "works", database_url=agent.url)
    monkeypatch.setattr("backend.json_db.works.JSONDataManager", lambda: journal)
    with maintenance.inventory.get_connection() as db:
        db.execute("INSERT INTO ITEMS (ID, INV_NO, SERIAL_NO, CI_TYPE) VALUES (73, NULL, 'WORK-72-X', 1)")

    agent.steps.extend([
        {"tool_calls": [call("itinvent.equipment.search", query="WORK-72"), maintenance.work, maintenance.stock]},
        {"answer_markdown": "Готово"},
    ])
    agent.request("Найди принтер WORK-72, зарегистрируй замену картриджа TN-54 и спиши 1 шт. 9061")
    cards = {row["action_type"]: row["id"] for row in actions(agent)}
    assert maintenance.balance() == 8
    assert not journal.load_json("cartridge_replacements.json", [])

    for kind, balance in [("itinvent.works.cartridge", 8), ("itinvent.consumable.consume", 7)]:
        url = f"/api/v1/chat/ai/actions/{cards[kind]}/confirm"
        barrier = Barrier(2)

        def confirm():
            barrier.wait(timeout=5)
            return agent.client.post(url).json()["status"]

        with ThreadPoolExecutor(max_workers=2) as pool:
            attempts = [pool.submit(confirm) for _ in range(2)]
            statuses = {attempt.result(timeout=10) for attempt in attempts}
        assert "confirmed" in statuses and statuses <= {"confirmed", "executing"}
        assert agent.client.post(url).json()["status"] == "confirmed"
        record, = journal.load_json("cartridge_replacements.json")
        assert record["serial_number"] == "WORK-72"
        assert maintenance.balance() == balance
