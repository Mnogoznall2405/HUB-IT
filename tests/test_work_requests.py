"""Read the actual model-visible HTTP results. Only the remote 1C data source is synthetic."""
import importlib
from types import SimpleNamespace
import pytest
from test_assistant_mcp import mcp_runtime, _grant_all_mcp_read_permissions, _grant, _report, _report_call

SEARCH = "hub_warehouse_it_requests_search"
GET = "hub_warehouse_it_requests_get"
TASKS = "hub_office_tasks_search"
REF = "99999999-1111-2222-3333-111111111111"
STAMP = "2026-12-01T10:00:00+05:00"


@pytest.fixture
def requests_api(mcp_runtime, monkeypatch):
    module = importlib.import_module("backend.ai_chat.tools.warehouse")
    _grant_all_mcp_read_permissions(mcp_runtime)
    target = {"request_ref": REF, "request_number": "101-ИТ", "stage": {"label": "Закрыта"},
              "initiator_name": "Сотрудник А", "responsible_name": "Сотрудник Б"}
    other = {**target, "request_number": "2101-ИТ", "request_ref": "another-request",
             "stage": {"label": "В работе"}}
    cache = dict(stale=False, age_seconds=40, ttl_seconds=180, refresh_error="private error", last_success_at=STAMP)
    data = SimpleNamespace(
        source=dict(items=[other,target], total=2, truncated=False, as_of=STAMP, cache=cache),
        detail={**target, "positions": [], "as_of": STAMP, "cache": cache}, seen=[],
    )

    async def search(**kwargs):
        data.seen.append(kwargs)
        return data.source

    async def get(request_ref):
        return data.detail

    monkeypatch.setattr(module, "_warehouse_service", lambda: SimpleNamespace(
        get_it_requests=search, get_it_request_detail=get))
    data.args = mcp_runtime, _grant(mcp_runtime)
    return data


def test_number_search_includes_closed_and_excludes_similar_numbers(requests_api):
    result = _report(*requests_api.args, SEARCH, request_number="101-ИТ")
    assert requests_api.seen[0]["view"] == "all" and requests_api.seen[0]["search"] == "101-ИТ"
    assert result["count"] == 1 and result["items"][0]["number"] == "101-ИТ"
    assert result["items"][0]["stage"] == "Закрыта"
    assert result["total"] == 1 and result["stale"] is False
    assert "private error" not in str(result)


def test_partial_number_match_must_not_look_absent(requests_api):
    requests_api.source.update(items=requests_api.source["items"][:1], next_cursor="next")
    data = _report(*requests_api.args, SEARCH, request_number="101-ИТ")
    assert not data["items"] and data["total"] is None and data["next_cursor"] == "next"
    assert data["truncated"] and data["has_more"]


@pytest.mark.parametrize("flag", ["stale", "truncated", "snapshot_changed", "has_more"])
def test_incomplete_1c_result_keeps_explicit_warning(requests_api,flag):
    requests_api.source.update({flag: True}, items=[], total=0)
    result = _report(*requests_api.args, SEARCH, query="склад")
    assert result["as_of"] == STAMP and result["notice"]
    assert result[flag] and "private error" not in str(result)
    if flag != "stale":
        assert result["truncated"] and result["total"] is None


def test_cache_past_its_lifetime_must_not_look_current(requests_api):
    requests_api.detail["cache"]["age_seconds"] = 185
    data = _report(*requests_api.args, GET, request_ref=REF)
    assert data["stale"] is True and data["notice"] and data["as_of"] == STAMP
    assert "private error" not in str(data)


def test_wrong_or_missing_source_is_an_error_not_an_empty_answer(requests_api):
    requests_api.detail["request_ref"] = "other-request"
    requests_api.source = {}
    assert _report_call(*requests_api.args, GET, request_ref=REF).get("isError")
    assert _report_call(*requests_api.args, SEARCH, view="all").get("isError")


def test_tasks_later_page_after_two_hundred_is_valid(mcp_runtime):
    grant = _grant(mcp_runtime)
    data = _report(mcp_runtime, grant, TASKS, role_scope="assignee", offset=201)
    assert data["count"] == 0 and data["offset"] == 201 and data["next_offset"] is None



@pytest.mark.parametrize("offset", [501, 10000])
def test_long_task_list_keeps_valid_pagination_after_output_shaping(mcp_runtime, monkeypatch, offset):
    module = importlib.import_module("backend.ai_chat.tools.office")

    def page(**params):
        return dict(total=10200, items=[
            dict(id=i + 1, title="Проверка " * 85, assignee_full_name="Исполнитель " * 9)
            for i in range(params["offset"], params["offset"] + params["limit"])
        ])

    monkeypatch.setattr(module.hub_service, "list_tasks", page)
    grant = _grant(mcp_runtime)
    data = _report(mcp_runtime, grant, TASKS, scope="all", limit=50, offset=offset)
    assert 0 < data["count"] < 50 and data["truncated"]
    assert data["count"] == data["returned_count"] == len(data["items"])
    assert data["scope_downgraded"] and "participates" in data["notice"]
    if offset == 10000:
        assert data["next_offset"] is None and not data["has_more"]
        assert "Сузьте" in data["notice"]
    else:
        assert data["next_offset"] == offset + data["count"] and data["has_more"]
        more = _report(mcp_runtime, grant, TASKS, scope="all", limit=1, offset=data["next_offset"])
        assert more["items"][0]["id"] == data["items"][-1]["id"] + 1


def test_search_known_number_on_next_page_keeps_source_scope_and_uncertainty(requests_api):
    requests_api.source.update(items=requests_api.source["items"][:1], next_cursor="next")
    page = _report(*requests_api.args, SEARCH, request_number="101-ИТ")
    requests_api.source.update(items=[requests_api.detail], next_cursor=None)
    data = _report(*requests_api.args, SEARCH, request_number="101-ИТ", cursor=page["next_cursor"])
    seen = requests_api.seen[-1]
    assert seen["view"] == "all" and seen["search"] == "101-ИТ" and seen["cursor"] == "next"
    assert data["items"][0]["number"] == "101-ИТ" and not data["has_more"]
    assert data["notice"] and data["total"] is None
