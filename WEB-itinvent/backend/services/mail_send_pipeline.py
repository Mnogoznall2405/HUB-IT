from __future__ import annotations

from typing import Any, Callable

from backend.services.mail_compose_orchestration import build_reply_forward_reference_headers
from backend.services.mail_draft_lifecycle import is_item_not_found
from backend.services.mail_reference_codec import normalize_attachment_content_id, referenced_inline_content_ids
from backend.services.mail_outgoing_html import extract_reply_new_body_html
from backend.services.mail_outgoing_attachment import exchange_attachment_kwargs


def _normalize_text(value: Any, default: str = "") -> str:
    if value is None:
        return default
    try:
        text = str(value).strip()
    except Exception:
        return default
    return text or default


def _has_prepared_native_reply_quote(body: Any) -> bool:
    return "data-mail-native-quote=" in _normalize_text(body).lower()


class MailSendPipelineError(Exception):
    def __init__(self, message: str, *, code: str = "MAIL_SEND_FAILED") -> None:
        super().__init__(message)
        self.code = code


MAIL_SEND_OUTCOME_UNKNOWN = "MAIL_SEND_OUTCOME_UNKNOWN"

# Server answers that do not prove the message was left unsent.
_AMBIGUOUS_EWS_ERRORS = frozenset({
    "ErrorInternalServerError",
    "ErrorInternalServerTransientError",
    "ErrorTimeoutExpired",
    # A busy store, dropped connection or resource exhaustion can still leave
    # a queued send behind: treating these as definitive failures would let a
    # user retry push a duplicate copy to real recipients.
    "ErrorServerBusy",
    "ErrorMailboxStoreUnavailable",
    "ErrorConnectionFailed",
    "ErrorConnectionFailedTransientError",
    "ErrorInsufficientResources",
})


def send_error_code(exc: BaseException) -> str:
    """``MAIL_SEND_FAILED`` only when the send provably did not happen.

    A transport failure (timeout, dropped connection, unreadable reply) after the request
    went out may hide an accepted message, so it must not be retried like a plain failure.
    """
    try:
        from exchangelib.errors import ResponseMessageError
    except Exception:
        return MAIL_SEND_OUTCOME_UNKNOWN
    if isinstance(exc, (ValueError, TypeError, AttributeError, KeyError)):
        return "MAIL_SEND_FAILED"  # local problem before the request was made
    if isinstance(exc, ResponseMessageError) and type(exc).__name__ not in _AMBIGUOUS_EWS_ERRORS:
        return "MAIL_SEND_FAILED"  # Exchange answered with a definitive refusal
    return MAIL_SEND_OUTCOME_UNKNOWN


REPLY_SOURCE_FIELDS = ("message_id", "references")
REPLY_INLINE_SOURCE_FIELDS = (*REPLY_SOURCE_FIELDS, "attachments")
FORWARD_SOURCE_FIELDS = ("message_id", "attachments")
DRAFT_SOURCE_FIELDS = ("attachments",)

def _attachment_content_ids(attachments: list[Any] | None) -> set[str]:
    return {
        str(getattr(attachment, "content_id", "") or "").strip()
        for attachment in (attachments or [])
        if str(getattr(attachment, "content_id", "") or "").strip()
    }


def _get_folder_item(folder_obj: Any, exchange_id: str, *, only_fields: tuple[str, ...] | None = None):
    if only_fields:
        try:
            return folder_obj.all().only(*only_fields).get(id=exchange_id)
        except Exception:
            pass
    try:
        return folder_obj.all().get(id=exchange_id)
    except Exception:
        return folder_obj.get(id=exchange_id)


def _default_exchange_classes() -> tuple[Any, Any, Any, Any]:
    try:
        from exchangelib import HTMLBody, Mailbox, Message
        from exchangelib.attachments import FileAttachment
    except Exception as exc:
        raise MailSendPipelineError(
            "exchangelib package is not installed",
            code="MAIL_EXCHANGELIB_MISSING",
        ) from exc
    return HTMLBody, Mailbox, Message, FileAttachment


class MailSendPipeline:
    def __init__(
        self,
        *,
        exchange_classes_factory: Callable[[], tuple[Any, Any, Any, Any]] = _default_exchange_classes,
    ) -> None:
        self.exchange_classes_factory = exchange_classes_factory

    def send(
        self,
        *,
        account: Any,
        send_plan: Any,
        attachments: list[Any],
        internet_message_id: str = "",
        retain_existing_attachments: list[str] | None = None,
        forward_attachment_refs: list[str] | None = None,
        decode_message_id: Callable[[str], tuple[Any, ...]],
        resolve_folder: Callable[[Any, str], tuple[Any, str]],
        locate_message_item: Callable[..., tuple[Any, str, Any]],
        collect_forwarded_attachments: Callable[..., list[Any]],
        item_message_id: Callable[[Any], str],
        resolve_attachment_id: Callable[[str], str],
        validate_attachments: Callable[[list[Any]], None],
        collect_draft_attachments: Callable[..., list[Any]] | None = None,
    ) -> Any:
        HTMLBody, Mailbox, Message, FileAttachment = self.exchange_classes_factory()
        outgoing_attachments = list(attachments or [])
        to_recipients = [Mailbox(email_address=email) for email in send_plan.recipients.to]
        cc_mailboxes = [Mailbox(email_address=email) for email in send_plan.recipients.cc]
        bcc_mailboxes = [Mailbox(email_address=email) for email in send_plan.recipients.bcc]
        body_payload = HTMLBody(send_plan.body) if send_plan.is_html else send_plan.body
        msg_kwargs = dict(
            account=account,
            folder=account.sent,
            subject=send_plan.subject,
            body=body_payload,
            to_recipients=to_recipients,
            cc_recipients=cc_mailboxes,
            bcc_recipients=bcc_mailboxes,
        )
        reply_message_id_value = ""
        reply_references = ""
        reply_item = None
        forward_message_id_value = ""

        def _resolve_attachment_id_set(tokens: list[str] | None) -> set[str]:
            resolved: set[str] = set()
            for token in (tokens or []):
                normalized = _normalize_text(token)
                if not normalized:
                    continue
                try:
                    resolved.add(resolve_attachment_id(normalized))
                except Exception as exc:
                    raise MailSendPipelineError(f"Invalid attachment reference: {exc}") from exc
            return resolved

        retain_attachment_ids = (
            _resolve_attachment_id_set(retain_existing_attachments)
            if retain_existing_attachments is not None
            else None
        )
        forward_retain_attachment_ids = (
            _resolve_attachment_id_set(forward_attachment_refs)
            if forward_attachment_refs is not None
            else None
        )

        recovered_forward = False
        if send_plan.draft_id:
            draft_folder_key, draft_exchange_id = decode_message_id(send_plan.draft_id)[:2]
            if draft_folder_key != "drafts":
                raise MailSendPipelineError("Draft id must point to drafts folder")
            draft_folder_obj, _ = resolve_folder(account, draft_folder_key)
            try:
                draft_item = _get_folder_item(
                    draft_folder_obj,
                    draft_exchange_id,
                    only_fields=DRAFT_SOURCE_FIELDS,
                )
            except Exception as exc:
                # Only the final lookup error itself may count as a missing draft:
                # the fallback chain in _get_folder_item runs inside the handler of
                # the previous attempt, so walking __context__ would misread a
                # terminal timeout as a missing item.
                missing = is_item_not_found(exc, follow_chain=False)
                if not (
                    missing
                    and send_plan.forward_message_id
                    and not send_plan.reply_to_message_id
                    and retain_existing_attachments == []
                ):
                    raise MailSendPipelineError(
                        "Не удалось открыть черновик. Проверьте сохранённые вложения и повторите попытку.",
                        code="MAIL_SEND_SOURCE_UNAVAILABLE",
                    ) from exc
                # This forward needs no files from the missing draft.
                recovered_forward = True
            else:
                draft_attachment_collector = collect_draft_attachments or collect_forwarded_attachments
                outgoing_attachments.extend(
                    draft_attachment_collector(
                        item=draft_item,
                        account=account,
                        retain_attachment_ids=retain_attachment_ids,
                    )
                )
                validate_attachments(outgoing_attachments)

        if send_plan.reply_to_message_id:
            reply_folder_key, reply_exchange_id = decode_message_id(send_plan.reply_to_message_id)[:2]
            reply_has_inline_references = send_plan.is_html and bool(referenced_inline_content_ids(send_plan.body))
            reply_source_fields = REPLY_INLINE_SOURCE_FIELDS if reply_has_inline_references else REPLY_SOURCE_FIELDS
            try:
                _reply_folder, _reply_key, reply_item = locate_message_item(
                    account,
                    folder_key=reply_folder_key,
                    exchange_id=reply_exchange_id,
                    only_fields=reply_source_fields,
                )
            except Exception as exc:
                raise MailSendPipelineError(f"Reply source message not found: {exc}") from exc
            reply_message_id_value = item_message_id(reply_item)
            reply_references = _normalize_text(getattr(reply_item, "references", None))
            if reply_has_inline_references:
                outgoing_attachments.extend(
                    collect_forwarded_attachments(
                        item=reply_item,
                        account=account,
                        body_html=send_plan.body,
                        inline_only=True,
                        reserved_content_ids=_attachment_content_ids(outgoing_attachments),
                    )
                )
                validate_attachments(outgoing_attachments)

        if send_plan.forward_message_id:
            forward_folder_key, forward_exchange_id = decode_message_id(send_plan.forward_message_id)[:2]
            try:
                _forward_folder, _forward_key, forward_item = locate_message_item(
                    account,
                    folder_key=forward_folder_key,
                    exchange_id=forward_exchange_id,
                    only_fields=FORWARD_SOURCE_FIELDS,
                )
            except Exception as exc:
                raise MailSendPipelineError(
                    "Не удалось открыть исходное письмо. Проверьте, что оно доступно в выбранном ящике.",
                    code="MAIL_SEND_SOURCE_UNAVAILABLE",
                ) from exc
            forward_message_id_value = item_message_id(forward_item)
            outgoing_attachments.extend(
                collect_forwarded_attachments(
                    item=forward_item,
                    account=account,
                    body_html=send_plan.body if send_plan.is_html else "",
                    retain_attachment_ids=forward_retain_attachment_ids,
                    reserved_content_ids=_attachment_content_ids(outgoing_attachments),
                )
            )
            validate_attachments(outgoing_attachments)
            if recovered_forward and send_plan.is_html:
                supplied_content_ids = {
                    normalize_attachment_content_id(content_id)
                    for content_id in _attachment_content_ids(outgoing_attachments)
                }
                if referenced_inline_content_ids(send_plan.body) - supplied_content_ids:
                    raise MailSendPipelineError(
                        "Не удалось восстановить встроенные изображения. Откройте исходное письмо заново.",
                        code="MAIL_SEND_SOURCE_UNAVAILABLE",
                    )

        msg_kwargs.update(
            build_reply_forward_reference_headers(
                reply_message_id=reply_message_id_value,
                reply_references=reply_references,
                forward_message_id=forward_message_id_value,
            )
        )

        threaded_reply = self._send_threaded_reply(
            account=account,
            send_plan=send_plan,
            reply_item=reply_item,
            outgoing_attachments=outgoing_attachments,
            to_recipients=to_recipients,
            cc_mailboxes=cc_mailboxes,
            bcc_mailboxes=bcc_mailboxes,
            html_body_cls=HTMLBody,
            internet_message_id=internet_message_id,
        )
        if threaded_reply is not None:
            return threaded_reply

        try:
            msg = Message(**msg_kwargs)
            if internet_message_id:
                try:
                    msg.message_id = internet_message_id
                except Exception:
                    pass
            for attachment in outgoing_attachments:
                msg.attach(FileAttachment(**exchange_attachment_kwargs(attachment)))
            msg.send_and_save()
            return msg
        except MailSendPipelineError:
            raise
        except Exception as exc:
            raise MailSendPipelineError(str(exc), code=send_error_code(exc)) from exc

    def _send_threaded_reply(
        self,
        *,
        account: Any,
        send_plan: Any,
        reply_item: Any,
        outgoing_attachments: list[Any],
        to_recipients: list[Any],
        cc_mailboxes: list[Any],
        bcc_mailboxes: list[Any],
        html_body_cls: Any,
        internet_message_id: str = "",
    ) -> Any | None:
        if reply_item is None or not send_plan.reply_to_message_id:
            return None
        if send_plan.draft_id or send_plan.forward_message_id or outgoing_attachments:
            return None
        # Native replies already contain the original formatted HTML. ReplyToItem
        # would discard it and rebuild a flattened "Original Message" history.
        if send_plan.is_html and _has_prepared_native_reply_quote(send_plan.body):
            return None
        create_reply = getattr(reply_item, "create_reply", None)
        if not callable(create_reply):
            return None

        new_body_html = extract_reply_new_body_html(send_plan.body) if send_plan.is_html else send_plan.body
        body_payload = html_body_cls(new_body_html) if send_plan.is_html else new_body_html
        try:
            reply = create_reply(
                subject=send_plan.subject,
                body=body_payload,
                to_recipients=to_recipients,
                cc_recipients=cc_mailboxes,
                bcc_recipients=bcc_mailboxes,
            )
        except Exception:
            return None

        # Best-effort correlation: the idempotency ledger stores this id so a
        # later reconciliation can match the Sent item to the send attempt.
        if internet_message_id:
            try:
                reply.message_id = internet_message_id
            except Exception:
                pass
        try:
            sent = reply.send(save_copy=True, copy_to_folder=getattr(account, "sent", None))
            return sent if sent is not None else reply
        except MailSendPipelineError:
            raise
        except Exception as exc:
            raise MailSendPipelineError(str(exc), code=send_error_code(exc)) from exc
