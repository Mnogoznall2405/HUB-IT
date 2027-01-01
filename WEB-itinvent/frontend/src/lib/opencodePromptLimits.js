// The dashboard and task drafts need the limits before a composer exists.
export const PROMPT_TEXT_BYTES = 128 * 1024;

// Keep one extra code unit so oversized pasted text cannot become a valid
// 128 KiB submission by being silently shortened to the limit at startup.
export const OPENCODE_STARTUP_DRAFT_CHARS = PROMPT_TEXT_BYTES + 1;
