"""SQLAlchemy models for the voice job registry (schema ``voice``)."""

from __future__ import annotations

from sqlalchemy import (
    Boolean,
    BigInteger,
    Column,
    DateTime,
    Float,
    Index,
    Integer,
    JSON,
    String,
    Text,
    func,
)
from sqlalchemy.orm import DeclarativeBase

from .db import VOICE_SCHEMA


class Base(DeclarativeBase):
    pass


class VoiceJob(Base):
    """One pipeline invocation: process / resume naming / enroll voice."""

    __tablename__ = "voice_jobs"

    id = Column(String(36), primary_key=True)
    kind = Column(String(16), nullable=False, default="process")  # process|resume|enroll|label
    status = Column(String(16), nullable=False, default="queued")  # queued|processing|done|failed|cancelled

    # Meeting/file identity
    base_filename = Column(String(512), nullable=True)
    original_filename = Column(String(1024), nullable=True)
    stored_path = Column(Text, nullable=True)
    file_size = Column(BigInteger, nullable=True)

    # Processing settings (mirrors run.py CLI flags) and result summary
    settings = Column(JSON, nullable=True)
    speaker_map = Column(JSON, nullable=True)
    enroll = Column(JSON, nullable=True)
    parent_job_id = Column(String(36), nullable=True)
    result = Column(JSON, nullable=True)

    stage = Column(String(64), nullable=True)
    progress = Column(Integer, nullable=False, default=0)
    error = Column(Text, nullable=True)
    log_tail = Column(Text, nullable=True)

    cancel_requested = Column(Boolean, nullable=False, default=False)

    # Warm-storage archive marker (Phase 5)
    archive_path = Column(Text, nullable=True)
    archive_at = Column(DateTime(timezone=True), nullable=True)

    created_by = Column(String(256), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    started_at = Column(DateTime(timezone=True), nullable=True)
    finished_at = Column(DateTime(timezone=True), nullable=True)
    updated_at = Column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )

    __table_args__ = (
        Index("ix_voice_jobs_base_filename", "base_filename"),
        Index("ix_voice_jobs_status", "status"),
        Index("ix_voice_jobs_created_at", "created_at"),
        Index("ix_voice_jobs_archive_at", "archive_at"),
        {"schema": VOICE_SCHEMA},
    )


class VoiceShareLink(Base):
    """Opaque share token for a meeting report; expiry enforced on resolve."""

    __tablename__ = "share_links"

    token = Column(String(64), primary_key=True)
    base_filename = Column(String(512), nullable=False)
    created_by = Column(String(256), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    expires_at = Column(DateTime(timezone=True), nullable=False)

    __table_args__ = (
        Index("ix_share_links_expires_at", "expires_at"),
        {"schema": VOICE_SCHEMA},
    )


class VoiceAssignmentStatus(Base):
    """Per-assignment status: pending / in_progress / done + comment."""

    __tablename__ = "voice_assignment_statuses"

    id = Column(String(36), primary_key=True)
    base_filename = Column(String(512), nullable=False)
    num = Column(String(16), nullable=False)  # display number at the time of marking
    item_key = Column(String(64), nullable=True)  # stable id (pipeline.assignment_key); NULL = legacy row
    task_id = Column(String(64), nullable=True)  # hub task created from this assignment
    status = Column(String(16), nullable=False, default="pending", server_default="pending")
    comment = Column(Text, nullable=True)
    marked_by = Column(String(256), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    updated_at = Column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )

    __table_args__ = (
        Index("ix_voice_assignment_statuses_base", "base_filename"),
        Index("uq_voice_assignment_statuses_base_key", "base_filename", "item_key", unique=True),
        {"schema": VOICE_SCHEMA},
    )


class VoiceLabelProject(Base):
    """Manual diarization labeling: auto draft from pyannote + human corrections."""

    __tablename__ = "label_projects"

    id = Column(String(36), primary_key=True)
    title = Column(String(512), nullable=False)
    original_filename = Column(String(1024), nullable=True)
    media_path = Column(Text, nullable=True)
    audio_path = Column(Text, nullable=True)  # browser-playable mp3 from the draft run
    duration = Column(Float, nullable=True)
    status = Column(String(16), nullable=False, default="queued", server_default="queued")  # queued|processing|ready|failed
    job_id = Column(String(36), nullable=True)  # latest draft job
    aux_job_id = Column(String(36), nullable=True)  # latest variant/enroll job
    settings = Column(JSON, nullable=True)
    variants = Column(JSON, nullable=True)  # {name: {segments, audio, separator, created_at}}
    auto_segments = Column(JSON, nullable=True)  # pyannote draft, kept for comparison
    segments = Column(JSON, nullable=True)  # current (human-corrected) labeling
    speakers = Column(JSON, nullable=True)  # {label: {name, user_id}}
    version = Column(Integer, nullable=False, default=0, server_default="0")  # optimistic lock for saves
    error = Column(Text, nullable=True)

    created_by = Column(String(256), nullable=True)
    updated_by = Column(String(256), nullable=True)
    edited_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    updated_at = Column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )

    __table_args__ = (
        Index("ix_label_projects_created_at", "created_at"),
        {"schema": VOICE_SCHEMA},
    )


class VoiceGlossaryTerm(Base):
    """Словарь компании: аббревиатуры, объекты, подрядчики. Кандидатов предлагает LLM, подтверждает человек."""

    __tablename__ = "glossary_terms"

    id = Column(String(36), primary_key=True)
    term = Column(String(120), nullable=False)
    term_key = Column(String(120), nullable=False)  # нормализованный термин (нижний регистр, ё->е): уникален
    kind = Column(String(16), nullable=False, default="other", server_default="other")  # abbr|object|org|doc|person|other
    expansion = Column(Text, nullable=True)  # расшифровка (для аббревиатур и документов)
    aliases = Column(JSON, nullable=True)  # неверные написания (ошибки распознавания) -> заменяются на term
    status = Column(String(16), nullable=False, default="candidate", server_default="candidate")  # candidate|confirmed|rejected
    core = Column(Boolean, nullable=False, default=False, server_default="false")  # общий термин компании: всегда в ядре промпта
    occurrences = Column(Integer, nullable=False, default=1, server_default="1")  # в скольких записях встретился как кандидат
    first_base = Column(String(512), nullable=True)
    last_base = Column(String(512), nullable=True)
    evidence = Column(Text, nullable=True)
    created_by = Column(String(256), nullable=True)
    updated_by = Column(String(256), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    updated_at = Column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )

    __table_args__ = (
        Index("uq_glossary_terms_term_key", "term_key", unique=True),
        Index("ix_glossary_terms_status", "status"),
        {"schema": VOICE_SCHEMA},
    )
