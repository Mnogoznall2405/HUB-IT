from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, UUID4


class MessageTaskCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    request_id: UUID4
    conversation_id: str = Field(min_length=1, max_length=36, pattern=r"^[a-zA-Z0-9_-]+$")
    message_id: str = Field(min_length=1, max_length=36, pattern=r"^[a-zA-Z0-9_-]+$")
    title: str = Field(min_length=3, max_length=255)
    assignee_user_id: int = Field(gt=0, strict=True)
    project_id: str = Field(min_length=1, max_length=64)
    due_at: AwareDatetime | None = None
