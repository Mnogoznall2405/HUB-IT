"""Strict OpenAI-compatible request/SSE helpers for internal HUB consumers."""
from __future__ import annotations

import base64
import binascii
import io
import json
import logging
import re
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from typing import Any, Literal

from PIL import Image, ImageCms, ImageOps, UnidentifiedImageError

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator


MAX_GATEWAY_TEXT_INPUT_BYTES = 32 * 1024 * 1024
# Backwards-compatible name: the text-only request budget.
MAX_GATEWAY_INPUT_BYTES = 32 * 1024 * 1024
MAX_GATEWAY_MULTIMODAL_INPUT_BYTES = 32 * 1024 * 1024
MAX_GATEWAY_OUTPUT_TOKENS = 16_000
MAX_OPENCODE_MESSAGES = 4096
MAX_GATEWAY_IMAGE_COUNT = 6
MAX_GATEWAY_IMAGE_BYTES = 1_250_000
MAX_GATEWAY_TOTAL_IMAGE_BYTES = 24 * 1024 * 1024
MAX_GATEWAY_IMAGE_PIXELS = 2_560_000
MAX_GATEWAY_IMAGE_DIMENSION = 1_600
MAX_GATEWAY_IMAGE_DATA_URL_CHARS = 1_800_000
_SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")


class OpenAiGatewayValidationError(ValueError):
    pass


class GatewayTextPart(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: Literal["text"]
    text: str = Field(max_length=128_000)


class GatewayImageUrl(BaseModel):
    model_config = ConfigDict(extra="ignore")

    url: str = Field(min_length=1, max_length=MAX_GATEWAY_IMAGE_DATA_URL_CHARS)
    detail: Literal["low", "high", "original", "auto"] | None = None


class GatewayImagePart(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: Literal["image_url"]
    image_url: GatewayImageUrl


GatewayContentPart = GatewayTextPart | GatewayImagePart


@dataclass(frozen=True)
class GatewayVisionPolicy:
    enabled: bool = False
    max_images: int = MAX_GATEWAY_IMAGE_COUNT
    max_image_bytes: int = MAX_GATEWAY_IMAGE_BYTES
    max_total_image_bytes: int = MAX_GATEWAY_TOTAL_IMAGE_BYTES
    max_image_pixels: int = MAX_GATEWAY_IMAGE_PIXELS
    max_image_dimension: int = MAX_GATEWAY_IMAGE_DIMENSION
    max_request_bytes: int = MAX_GATEWAY_MULTIMODAL_INPUT_BYTES


class GatewayToolCallFunction(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str = Field(min_length=1, max_length=128)
    arguments: str = Field(default="{}", max_length=128_000)

    @model_validator(mode="after")
    def _validate_name(self):
        if not _SAFE_NAME_RE.fullmatch(self.name):
            raise ValueError("Invalid tool function name")
        return self


class GatewayToolCall(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str = Field(min_length=1, max_length=128)
    type: Literal["function"] = "function"
    function: GatewayToolCallFunction


class GatewayChatMessage(BaseModel):
    model_config = ConfigDict(extra="ignore")

    role: Literal["system", "user", "assistant", "tool"]
    content: str | list[GatewayContentPart] | None = None
    # Stock OpenCode/ai-sdk replays provider-native reasoning state on prior
    # assistant messages.  These five keys are the complete reasoning replay
    # surface of the pinned v2.4.2 OpenAI Chat protocol; arbitrary unknown
    # message keys remain forbidden.
    reasoning: str | None = Field(default=None, max_length=128_000)
    reasoning_content: str | None = Field(default=None, max_length=128_000)
    reasoning_text: str | None = Field(default=None, max_length=128_000)
    reasoning_details: list[dict[str, Any]] | None = Field(default=None, max_length=128)
    reasoning_opaque: str | None = Field(default=None, max_length=128_000)
    name: str | None = Field(default=None, max_length=128)
    tool_call_id: str | None = Field(default=None, max_length=128)
    tool_calls: list[GatewayToolCall] = Field(default_factory=list, max_length=64)

    @model_validator(mode="after")
    def _validate_role_fields(self):
        reasoning_fields = (
            self.reasoning,
            self.reasoning_content,
            self.reasoning_text,
            self.reasoning_details,
            self.reasoning_opaque,
        )
        if self.role != "assistant" and any(value is not None for value in reasoning_fields):
            raise ValueError("Reasoning content belongs to assistant messages")
        if self.role == "tool" and not self.tool_call_id:
            raise ValueError("Tool messages require tool_call_id")
        if self.role != "user" and isinstance(self.content, list) and any(
            isinstance(part, GatewayImagePart) for part in self.content
        ):
            raise ValueError("Image content belongs to user messages")
        if self.name and not _SAFE_NAME_RE.fullmatch(self.name):
            raise ValueError("Invalid message name")
        return self


class GatewayFunctionDefinition(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str = Field(min_length=1, max_length=128)
    description: str = Field(default="", max_length=8_000)
    parameters: dict[str, Any] = Field(default_factory=dict)
    strict: bool | None = None

    @model_validator(mode="after")
    def _validate_name(self):
        if not _SAFE_NAME_RE.fullmatch(self.name):
            raise ValueError("Invalid tool definition name")
        return self


class GatewayToolDefinition(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: Literal["function"] = "function"
    function: GatewayFunctionDefinition


class GatewayNamedToolChoiceFunction(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str = Field(min_length=1, max_length=128)

    @model_validator(mode="after")
    def _validate_name(self):
        if not _SAFE_NAME_RE.fullmatch(self.name):
            raise ValueError("Invalid named tool choice")
        return self


class GatewayNamedToolChoice(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: Literal["function"] = "function"
    function: GatewayNamedToolChoiceFunction


class GatewayStreamOptions(BaseModel):
    model_config = ConfigDict(extra="ignore")

    include_usage: bool = True


class OpenAiChatCompletionRequest(BaseModel):
    """Permissive ingress / strict egress: accepts stock OpenCode-shaped requests.

    Unknown keys at every object level are silently dropped during validation
    (never forwarded upstream: the outgoing payload is rebuilt exclusively from
    vetted model fields). Protective enforcement is unaffected: forced model,
    output-token clamp, input budgets, stream enforcement and vision policy.
    Structural violations (wrong types, invalid enums, empty message lists,
    policy-breaching image parts) are still rejected.
    """

    model_config = ConfigDict(extra="ignore")

    model: str = Field(default="hub/opencode", max_length=200)
    messages: list[GatewayChatMessage] = Field(min_length=1, max_length=256)
    temperature: float = Field(default=0.2, ge=0.0, le=2.0)
    max_tokens: int | None = Field(default=None, ge=1)
    max_completion_tokens: int | None = Field(default=None, ge=1)
    stream: bool = True
    stream_options: GatewayStreamOptions | None = None
    tools: list[GatewayToolDefinition] = Field(default_factory=list, max_length=128)
    tool_choice: Literal["none", "auto", "required"] | GatewayNamedToolChoice | None = None
    top_p: float | None = Field(default=None, gt=0.0, le=1.0)
    frequency_penalty: float | None = Field(default=None, ge=-2.0, le=2.0)
    presence_penalty: float | None = Field(default=None, ge=-2.0, le=2.0)
    stop: str | list[str] | None = None
    # Stock OpenCode reasoning activation: emitted when the model entry carries
    # reasoningEffort settings; passthrough to OpenCode Go which natively
    # understands reasoning_effort for reasoning-capable models.
    reasoning_effort: str | None = Field(default=None, max_length=32)


# Only the assistant route selects this schema. OpenCode replays individual
# tool calls and results, so short turns can outgrow the sandbox's row limit
# well before token-based compaction. The overall byte budget still applies.
class _OpenCodeTextPart(GatewayTextPart):
    text: str = Field(max_length=128 * 1024)


class _OpenCodeChatMessage(GatewayChatMessage):
    content: str | list[_OpenCodeTextPart | GatewayImagePart] | None = None


class _OpenCodeChatCompletionRequest(OpenAiChatCompletionRequest):
    messages: list[_OpenCodeChatMessage] = Field(min_length=1, max_length=MAX_OPENCODE_MESSAGES)


def _invalid_image() -> OpenAiGatewayValidationError:
    return OpenAiGatewayValidationError("Invalid image attachment")


def _decode_image_data_url(url: str) -> tuple[str, bytes, str]:
    if not url.startswith("data:"):
        raise _invalid_image()
    metadata, separator, payload = url[5:].partition(",")
    if not separator or not payload:
        raise _invalid_image()
    parts = [part.strip().lower() for part in metadata.split(";") if part.strip()]
    if len(parts) != 2 or parts[1] != "base64":
        raise _invalid_image()
    mime = parts[0]
    if mime not in {"image/png", "image/jpeg", "image/webp", "image/gif"}:
        raise _invalid_image()
    try:
        raw = base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise _invalid_image() from exc
    if not raw or base64.b64encode(raw).decode("ascii") != payload:
        raise _invalid_image()
    return mime, raw, payload


def _image_format_mime(format_name: str | None) -> str:
    return {
        "PNG": "image/png",
        "JPEG": "image/jpeg",
        "WEBP": "image/webp",
        "GIF": "image/gif",
    }.get(str(format_name or ""), "")


def _color_managed_pixels(image: Image.Image) -> Image.Image:
    working = image
    icc_profile = image.info.get("icc_profile")
    if icc_profile and image.mode in {"RGB", "RGBA"}:
        try:
            source_profile = ImageCms.ImageCmsProfile(io.BytesIO(icc_profile))
            srgb_profile = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB"))
            converted = ImageCms.profileToProfile(image, source_profile, srgb_profile, outputMode=image.mode)
            if converted is not None:
                working = converted
        except (OSError, ValueError, ImageCms.PyCMSError):
            # A malformed or unsupported profile carries no usable color contract.
            # The pixel matrix is still safe to use after the profile is discarded.
            working = image

    converted_mode = working
    if working.mode == "P":
        converted_mode = working.convert("RGBA" if "transparency" in working.info else "RGB")

    # Image.frombytes creates a fresh image object with an empty info mapping.
    # Unlike Image.copy() or exif_transpose(), it cannot carry ICC/EXIF/XMP or
    # unknown container metadata into Pillow's encoders.
    clean = Image.frombytes(converted_mode.mode, converted_mode.size, converted_mode.tobytes())
    if converted_mode is not working:
        converted_mode.close()
    if working is not image:
        working.close()
    return clean


def _canonicalize_image(image: Image.Image, image_format: str) -> tuple[bytes, str]:
    # Canonicalization is mandatory: external providers receive pixels re-encoded
    # from the validated image, never the original container bytes. This removes
    # metadata, unknown chunks, trailing bytes and polyglot payloads by construction.
    transposed = ImageOps.exif_transpose(image)
    target_format = "PNG" if image_format == "GIF" else image_format
    target_mime = _image_format_mime(target_format)
    output = io.BytesIO()
    save_image = _color_managed_pixels(transposed)
    if image_format == "JPEG" and transposed.info.get("qtables") is not None:
        save_image.info["qtables"] = transposed.info["qtables"]
    try:
        if target_format == "JPEG":
            if save_image.mode not in {"RGB", "L"}:
                save_image = save_image.convert("RGB")
            try:
                save_image.save(output, format="JPEG", quality="keep", optimize=True)
            except (TypeError, ValueError, OSError):
                output = io.BytesIO()
                save_image.save(output, format="JPEG", quality=95, optimize=True)
        elif target_format == "PNG":
            save_image.save(output, format="PNG", optimize=True)
        elif target_format == "WEBP":
            save_image.save(output, format="WEBP", lossless=True)
        else:
            raise _invalid_image()
    except (OSError, ValueError) as exc:
        raise _invalid_image() from exc
    finally:
        if save_image is not transposed:
            save_image.close()
        if transposed is not image:
            transposed.close()
    return output.getvalue(), target_mime

def _validated_image_data_url(url: str, policy: GatewayVisionPolicy) -> tuple[str, int]:
    mime, raw, payload = _decode_image_data_url(url)
    if len(raw) > policy.max_image_bytes:
        raise _invalid_image()
    try:
        with Image.open(io.BytesIO(raw)) as probe:
            image_format = str(probe.format or "")
            if _image_format_mime(image_format) != mime:
                raise _invalid_image()
            width, height = probe.size
            if (
                width <= 0
                or height <= 0
                or width > policy.max_image_dimension
                or height > policy.max_image_dimension
                or width * height > policy.max_image_pixels
                or int(getattr(probe, "n_frames", 1) or 1) != 1
            ):
                raise _invalid_image()
            probe.verify()
        with Image.open(io.BytesIO(raw)) as image:
            image.load()
            canonical, canonical_mime = _canonicalize_image(image, image_format)
    except OpenAiGatewayValidationError:
        raise
    except (UnidentifiedImageError, OSError, ValueError, SyntaxError, EOFError) as exc:
        raise _invalid_image() from exc

    if not canonical or len(canonical) > policy.max_image_bytes:
        raise _invalid_image()
    try:
        with Image.open(io.BytesIO(canonical)) as check:
            if _image_format_mime(str(check.format or "")) != canonical_mime:
                raise _invalid_image()
            width, height = check.size
            if width <= 0 or height <= 0 or width > policy.max_image_dimension or height > policy.max_image_dimension or width * height > policy.max_image_pixels or int(getattr(check, "n_frames", 1) or 1) != 1:
                raise _invalid_image()
            check.verify()
    except OpenAiGatewayValidationError:
        raise
    except (UnidentifiedImageError, OSError, ValueError, SyntaxError, EOFError) as exc:
        raise _invalid_image() from exc
    encoded = base64.b64encode(canonical).decode("ascii")
    if len(encoded) + len(mime) + 20 > MAX_GATEWAY_IMAGE_DATA_URL_CHARS:
        raise _invalid_image()
    return f"data:{canonical_mime};base64,{encoded}", len(canonical)


def _normalize_image_parts(parts: list[GatewayImagePart], policy: GatewayVisionPolicy) -> None:
    if len(parts) > policy.max_images:
        raise OpenAiGatewayValidationError("Too many image attachments")
    total_bytes = 0
    for part in parts:
        normalized_url, size = _validated_image_data_url(part.image_url.url, policy)
        total_bytes += size
        if total_bytes > policy.max_total_image_bytes:
            raise OpenAiGatewayValidationError("Image attachments exceed the total input budget")
        part.image_url.url = normalized_url


def normalize_gateway_request(
    payload: dict[str, Any],
    *,
    forced_model: str,
    maximum_output_tokens: int = MAX_GATEWAY_OUTPUT_TOKENS,
    allow_non_streaming: bool = False,
    opencode_session: bool = False,
    vision_policy: GatewayVisionPolicy | None = None,
) -> dict[str, Any]:
    """Validate a sandbox request and map it to ``OpenRouterClient`` arguments."""
    try:
        schema = _OpenCodeChatCompletionRequest if opencode_session else OpenAiChatCompletionRequest
        request = schema.model_validate(payload)
    except ValidationError as exc:
        # Report schema locations only: never include input values or prompts.
        known = {'seed', 'user', 'metadata', 'reasoning_effort', 'verbosity', 'parallel_tool_calls', 'response_format', 'store'}.union(*(model.model_fields for model in (
            OpenAiChatCompletionRequest, GatewayChatMessage, GatewayTextPart,
            GatewayImagePart, GatewayImageUrl,
            GatewayToolCall, GatewayToolCallFunction, GatewayToolDefinition,
            GatewayFunctionDefinition, GatewayNamedToolChoice,
        )))
        issues = [(error['type'], '.'.join(str(part) if isinstance(part, int) or part in known else '<extra>'
                    for part in error['loc'])) for error in exc.errors(include_input=False, include_context=False, include_url=False)]
        logging.getLogger(__name__).warning('Gateway schema validation failed: %s', issues)
        raise OpenAiGatewayValidationError("Invalid OpenAI-compatible request") from exc
    except Exception as exc:
        raise OpenAiGatewayValidationError("Invalid OpenAI-compatible request") from exc

    if not request.stream and not allow_non_streaming:
        raise OpenAiGatewayValidationError("Invalid OpenAI-compatible request")

    image_parts = [
        part
        for message in request.messages
        if isinstance(message.content, list)
        for part in message.content
        if isinstance(part, GatewayImagePart)
    ]
    policy = vision_policy or GatewayVisionPolicy()
    if image_parts:
        if not policy.enabled:
            raise OpenAiGatewayValidationError("Image input is disabled by assistant policy")
        _normalize_image_parts(image_parts, policy)

    encoded = json.dumps(request.model_dump(mode="json"), ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    request_budget = policy.max_request_bytes if image_parts else MAX_GATEWAY_TEXT_INPUT_BYTES
    if len(encoded) > request_budget:
        raise OpenAiGatewayValidationError("Gateway request exceeds the input budget")
    resolved_model = str(forced_model or "").strip()
    if not resolved_model:
        raise OpenAiGatewayValidationError("Gateway model is not configured")

    requested_output = request.max_completion_tokens or request.max_tokens or 4_000
    output_cap = max(1, min(int(maximum_output_tokens), MAX_GATEWAY_OUTPUT_TOKENS))
    messages: list[dict[str, Any]] = []
    for item in request.messages:
        dumped = item.model_dump(mode="json", exclude_none=True)
        # Strict providers (e.g. DeepSeek via OpenCode Go) reject an explicit
        # empty tool_calls array with 400; an empty array is equivalent to an
        # absent field in OpenAI semantics, so drop it before forwarding.
        if isinstance(dumped.get("tool_calls"), list) and not dumped["tool_calls"]:
            dumped.pop("tool_calls", None)
        messages.append(dumped)
    normalized: dict[str, Any] = {
        "messages": messages,
        "model": resolved_model,
        "temperature": float(request.temperature),
        "max_tokens": min(int(requested_output), output_cap),
    }
    if allow_non_streaming:
        normalized["stream"] = bool(request.stream)
    if request.reasoning_effort is not None:
        normalized["reasoning_effort"] = request.reasoning_effort
    if request.tools:
        normalized["tools"] = [item.model_dump(mode="json", exclude_none=True) for item in request.tools]
    if request.tool_choice is not None:
        normalized["tool_choice"] = (
            request.tool_choice.model_dump(mode="json", exclude_none=True)
            if isinstance(request.tool_choice, GatewayNamedToolChoice)
            else request.tool_choice
        )
    return normalized


def _chunk_payload(chunk: Any) -> dict[str, Any]:
    if isinstance(chunk, dict):
        return chunk
    model_dump = getattr(chunk, "model_dump", None)
    if callable(model_dump):
        payload = model_dump(mode="json", exclude_none=True)
        if isinstance(payload, dict):
            return payload
    raise OpenAiGatewayValidationError("Provider returned an unsupported streaming chunk")


# Response-projection whitelists. The corporate gateway must not forward provider
# extension fields: they are uncontrolled schema surface (usage cost internals,
# upstream provider metadata, vendor-specific debugging fields) and corporate
# clients only consume the OpenAI-compatible contract below. Reasoning fields are
# kept because DeepSeek reasoning roundtrips through them.
_COMPLETION_TOP_FIELDS = frozenset({"id", "object", "created", "model", "choices", "usage", "system_fingerprint", "service_tier"})
_CHOICE_FIELDS = frozenset({"index", "message", "delta", "finish_reason", "logprobs"})
_MESSAGE_FIELDS = frozenset({"role", "content", "tool_calls", "reasoning_content", "reasoning", "refusal", "function_call"})
_TOOL_CALL_FIELDS = frozenset({"index", "id", "type", "function"})
_FUNCTION_FIELDS = frozenset({"name", "arguments"})
_USAGE_FIELDS = frozenset({"prompt_tokens", "completion_tokens", "total_tokens", "prompt_tokens_details", "completion_tokens_details"})


def _project_mapping(value: Any, allowed: frozenset) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {}
    return {key: item for key, item in value.items() if key in allowed}


def project_openai_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """Project a provider completion/chunk onto the whitelisted OpenAI-compatible shape."""
    projected = _project_mapping(payload, _COMPLETION_TOP_FIELDS)
    usage = payload.get("usage")
    if isinstance(usage, dict) and "usage" in projected:
        projected["usage"] = _project_mapping(usage, _USAGE_FIELDS)
    choices = payload.get("choices")
    if isinstance(choices, list):
        projected_choices = []
        for choice in choices:
            if not isinstance(choice, dict):
                continue
            projected_choice = _project_mapping(choice, _CHOICE_FIELDS)
            for key in ("message", "delta"):
                message = choice.get(key)
                if isinstance(message, dict) and key in projected_choice:
                    projected_message = _project_mapping(message, _MESSAGE_FIELDS)
                    tool_calls = message.get("tool_calls")
                    if isinstance(tool_calls, list) and "tool_calls" in projected_message:
                        projected_calls = []
                        for call in tool_calls:
                            if not isinstance(call, dict):
                                continue
                            projected_call = _project_mapping(call, _TOOL_CALL_FIELDS)
                            function = call.get("function")
                            if isinstance(function, dict) and "function" in projected_call:
                                projected_call["function"] = _project_mapping(function, _FUNCTION_FIELDS)
                            projected_calls.append(projected_call)
                        projected_message["tool_calls"] = projected_calls
                    projected_choice[key] = projected_message
            projected_choices.append(projected_choice)
        projected["choices"] = projected_choices
    return projected


def iter_openai_sse(
    chunks: Iterable[Any],
    *,
    model_override: str | None = None,
    project: bool = False,
) -> Iterator[bytes]:
    """Serialize provider chunks without buffering model output in HUB memory."""
    try:
        for chunk in chunks:
            chunk_payload = _chunk_payload(chunk)
            if project:
                chunk_payload = project_openai_payload(chunk_payload)
            if model_override:
                chunk_payload.pop("provider", None)
                chunk_payload["model"] = str(model_override)
            payload = json.dumps(chunk_payload, ensure_ascii=False, separators=(",", ":"))
            yield f"data: {payload}\n\n".encode("utf-8")
        yield b"data: [DONE]\n\n"
    finally:
        close = getattr(chunks, "close", None)
        if callable(close):
            close()
