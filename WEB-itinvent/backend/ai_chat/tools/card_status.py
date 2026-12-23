"""Read a shared portal card without confirming, reconciling or retrying it."""
from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field

from backend.ai_chat.tools.base import AiTool, AiToolResult
from backend.ai_chat.tools.context import ASSISTANT_CARD_STATUS, AiToolExecutionContext
from backend.ai_chat.tools.registry import ai_tool_registry


class CardStatusArgs(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    pending_action_id: str = Field(pattern=r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')


class CardStatusTool(AiTool):
    tool_id = ASSISTANT_CARD_STATUS
    input_model = CardStatusArgs
    description = (
        'Check a previous HUB confirmation card by exact pending_action_id from a draft in this conversation. '
        'Read only. Only status=confirmed with success=true proves execution, not delivery to a recipient. '
        'Use task_id, never pending_action_id, for task follow-ups. Never retry an unknown outcome or poll in a loop. '
        'For a pending new letter the response may carry edit_ref: copy it exactly into office.action.mail_send_draft '
        'only when the employee explicitly asks to correct that letter.'
    )

    def execute(self, *, context: AiToolExecutionContext, args: CardStatusArgs) -> AiToolResult:
        from backend.ai_chat.action_inbox import shared_card_status

        session = context.tool_settings.get('shared_card_session')
        data = None
        if (session and context.bot_id == 'hub-assistant-mcp' and context.intent_mode == 'read'
                and context.user_payload.get('_shared_actions') and self.tool_id in context.enabled_tools):
            data = shared_card_status(user_id=int(context.user_id), session_id=session, action_id=args.pending_action_id,
                                      enabled_tools=context.enabled_tools, database_id=context.effective_database_id)
        if data is None:
            return AiToolResult(tool_id=self.tool_id, ok=False, error='Card unavailable. Do not assume success or repeat the action.')
        return AiToolResult(tool_id=self.tool_id, ok=True, data=data)


ai_tool_registry.register(CardStatusTool())
