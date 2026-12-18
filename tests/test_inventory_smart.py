from backend.services.inventory_smart import DAY, HOUR, LIMIT, MAX_DRIVES, observe


NOW = DAY * 21000


def disk(serial, wear=0, errors=0):
    return {"serial_number": serial, "model": "SSD", "wear_out_percentage": wear,
            "extended_info": {"read_errors_uncorrected": errors}}


def test_tracks_by_unique_identity_not_position_or_model():
    old = {"storage": observe(None, [disk("SN-A", 1), disk("SN-B", 9)], NOW)}
    b, a = observe(old, [disk("SN-B", 10), disk(" sn-a ", 3)], NOW + HOUR)
    assert [p["wear_pct"] for p in a["smart_history"]] == [1, 3]
    assert [p["wear_pct"] for p in b["smart_history"]] == [9, 10]
    for changed in (disk("SN-C"), {**disk("SN-A"), "model": "NEW"}):
        assert len(observe(old, [changed], NOW + HOUR)[0]["smart_history"]) == 1
    duplicate = {"storage": [a, a]}
    assert len(observe(duplicate, [disk("SN-A")], NOW + 2 * HOUR)[0]["smart_history"]) == 1
    for row in observe(old, [disk("SN-A"), disk("sn-a"), disk("unknown"), disk("0000"), disk(None)], NOW + HOUR):
        assert "smart_history" not in row


def test_only_actual_measurements_are_history_and_client_history_is_ignored():
    fake = {**disk("AB12", 0, 0), "smart_history": [{"at": NOW - HOUR, "temp_c": 99}]}
    previous = observe(None, [fake], NOW)
    assert previous[0]["smart_history"] == [{"at": NOW, "wear_pct": 0, "read_errors_uncorrected": 0}]
    assert fake["smart_history"][0]["temp_c"] == 99
    for invalid in (True, None, -1, 2**53, "oops"):
        bad = {**disk("AB12", invalid, invalid), "temperature": 255}
        new = observe({"storage": previous}, [bad], NOW + HOUR)
        assert new[0]["smart_history"] == previous[0]["smart_history"]
        assert "smart_history" not in observe({"storage": previous}, [bad], NOW + 8 * DAY)[0]


def test_hour_and_host_bounds_preserve_all_current_disks():
    storage = []
    for i in range(2 * (LIMIT + 1)):
        storage = observe({"storage": storage}, [disk(f"UNIT-{j}", i) for j in range(MAX_DRIVES + 1)], NOW + i * HOUR // 2)
    assert len(storage) == MAX_DRIVES + 1
    assert "smart_history" not in storage[-1]
    assert [p["wear_pct"] for p in storage[0]["smart_history"]] == list(range(3, 2 * LIMIT + 2, 2))
