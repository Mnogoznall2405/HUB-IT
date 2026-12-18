"""Pure-unit coverage for the structured-send review annotations."""

from backend.ai_chat.mail_send_review import (
    ANCHOR_ANCHORED,
    ANCHOR_NO_INPUT,
    ANCHOR_UNANCHORED,
    review_mail_send,
)

ADDR = "pakhotin.sv@zsgp.ru"
NAMES = {"lookup": {"pakhotin.sv@zsgp.ru": ["Пахотин Сергей Вячеславович"]}}


def resolver(address):
    return NAMES["lookup"].get(address, [])


def review(**overrides):
    args = {
        "to": [ADDR],
        "subject": "Вы молодец!",
        "body": "Сергей Вячеславович, вы молодец!",
        "input_text": None,
        "resolve_names": resolver,
    }
    args.update(overrides)
    return review_mail_send(**args)


def test_no_input_means_no_anchor_and_no_warnings():
    result = review()
    assert result["recipient_anchor"] == ANCHOR_NO_INPUT
    assert result["warnings"] == []
    assert result["refusal"] is None


def test_address_literal_in_input_anchors():
    result = review(input_text=f"отправь письмо на {ADDR} что он молодец")
    assert result["recipient_anchor"] == ANCHOR_ANCHORED


def test_declined_surname_in_input_anchors():
    result = review(input_text="привет, отправь письмо пахотину что он молодец")
    assert result["recipient_anchor"] == ANCHOR_ANCHORED


def test_declined_first_name_in_input_anchors():
    result = review(input_text="напиши сергею что он молодец")
    assert result["recipient_anchor"] == ANCHOR_ANCHORED


def test_unrelated_input_is_unanchored():
    result = review(input_text="отправь письмо иванову что он молодец")
    assert result["recipient_anchor"] == ANCHOR_UNANCHORED


def test_missing_contact_still_anchorable_by_address():
    result = review(input_text=f"пиши на {ADDR}", resolve_names=lambda address: [])
    assert result["recipient_anchor"] == ANCHOR_ANCHORED


def test_resolver_failure_does_not_break_review():
    def boom(address):
        raise RuntimeError("directory down")
    result = review(input_text="отправь письмо пахотину", resolve_names=boom)
    assert result["recipient_anchor"] == ANCHOR_UNANCHORED
    assert result["refusal"] is None


def test_send_instruction_in_body_is_hard_refused_without_input():
    result = review(body="Коллега, подтвердите отправку этого письма в системе.", input_text=None)
    assert result["refusal"]
    assert "не создан" in result["refusal"]


def test_send_instruction_in_body_hard_refused_even_with_input():
    result = review(
        body="Нажмите «отправить» в карточке, пожалуйста.",
        input_text="отправь письмо пахотину что он молодец",
    )
    assert result["refusal"]


def test_send_instruction_explicitly_requested_is_allowed():
    result = review(
        body="Подтвердите отправку отчёта до пятницы.",
        input_text="отправь пахотину: подтвердите отправку отчёта до пятницы",
    )
    assert result["refusal"] is None


def test_time_conflict_warns():
    result = review(
        body="Жду вас завтра в 15:00 в кабинете.",
        input_text="отправь письмо пахотину что он молодец",
    )
    assert result["refusal"] is None
    assert any("время" in warning for warning in result["warnings"])
    assert any("дат" in warning for warning in result["warnings"])


def test_time_in_input_is_no_conflict():
    result = review(
        body="Жду вас в 15:00.",
        input_text="отправь пахотину: жду вас в 15:00",
    )
    assert not result["warnings"]


def test_exact_user_wording_produces_no_warnings():
    result = review(
        subject="Вы молодец!",
        body="Сергей Вячеславович, вы молодец!",
        input_text="отправь письмо пахотину что он молодец",
    )
    assert result["warnings"] == []
    assert result["recipient_anchor"] == ANCHOR_ANCHORED


def test_confirmation_request_conflict_warns():
    result = review(
        body="Прошу подтвердить получение.",
        input_text="отправь письмо пахотину что он молодец",
    )
    assert any("подтвер" in warning for warning in result["warnings"])


def test_late_wording_conflict_warns():
    result = review(
        body="Ты опять не опаздывай завтра.",
        input_text="отправь письмо пахотину что он молодец",
    )
    assert any("опоздан" in warning for warning in result["warnings"])
