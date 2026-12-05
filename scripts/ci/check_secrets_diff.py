"""Secret scan on added lines of a diff. Findings are redacted in output.

Usage: python scripts/ci/check_secrets_diff.py <unified-diff-file>
Exit 0 = no findings, 1 = potential secrets found.

Matching model (revised after independent review of PR #130):

- Every specialized signature (private key, AWS, JWT, DSN, telegram, bearer) is
  evaluated independently per match. No structural exception ever suppresses them;
  their shapes do not occur in ordinary code identifiers.
- The generic assignment pattern is evaluated per match, not per line. A line may
  carry several assignments; suppressing one structural value must never hide a
  second real literal on the same line.
- Structural suppression applies ONLY to unquoted values inside code files:
  call expressions, identifier/property/accessor chains and indexed or
  generic-bracket access expressions (for example a parameter passed as
  cts.Token, an element read as vocab[bestIndex], or a type annotation such
  as Optional[str]) are syntactic code, never credential literals. Quoted
  literals always fire — an alphabetic passphrase is a real credential shape,
  so composition rules are unsound. Data/config files (.env, yaml, json,
  ini...) get no structural suppression at all: unquoted values there are
  data, not code.
"""
from __future__ import annotations

import os
import re
import sys

PRIVATE_KEY = ("private key block", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY"))
AWS_KEY = ("aws access key", re.compile(r"\bAKIA[0-9A-Z]{16}\b"))
JWT = ("jwt literal", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b"))
DSN = ("postgres/mysql dsn with password", re.compile(r"(?i)(postgres(?:ql)?|mysql|mongodb)://[^\s:@/]+:[^\s@/]+@"))
TELEGRAM = ("telegram bot token", re.compile(r"\b\d{8,10}:[A-Za-z0-9_-]{35}\b"))
BEARER = ("bearer token literal", re.compile(r"(?i)bearer\s+([a-z0-9_\-.]{20,})"))
GENERIC = ("generic api token assignment", re.compile(r"(?i)(api[_-]?key|secret|token|password|passwd|pwd)(?:[_-][a-z0-9]+)*\s*[:=]\s*(?P<quote>['\"]?)(?P<value>[^\s'\"]{12,})"))

# High-precision shapes: no structural suppression, ever.
SPECIALIZED = [PRIVATE_KEY, AWS_KEY, JWT, DSN, TELEGRAM]

CODE_FILE_EXTENSIONS = {
    ".py", ".cs", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".java", ".go",
    ".rb", ".cpp", ".c", ".h", ".hpp", ".ps1", ".psm1", ".sh", ".sql", ".php",
    ".rs", ".kt", ".swift", ".vb", ".fs", ".cshtml", ".razor",
}

# Unquoted identifier/property/accessor chain: `cts.Token`, `input?.token`, `cachedToken`.
_IDENTIFIER_CHAIN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(?:(?:\?)?\.[A-Za-z_][A-Za-z0-9_]*)*$")

# Indexed or generic-bracket access on an identifier chain: `vocab[bestIndex]`,
# `text[start..position]`, `Optional[str]`. Bracket content has no whitespace by
# construction (the value capture already stopped at whitespace). A credential
# literal is an opaque continuous string; it never has the shape of an
# identifier chain with language bracket syntax.
_INDEXED_ACCESS = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(?:(?:\?)?\.[A-Za-z_][A-Za-z0-9_]*)*(?:\[[^\[\]\s]+\])+$")

# Placeholders and documented dummy values that must not fire. Applied per matched
# value, never to the whole line.
ALLOWLIST = re.compile(
    r"(?i)(example|placeholder|dummy|changeme|change-me|xxxxx|yyyyy|<[a-z_]+>|\$\{|\%\(|\.\.\.|test[_-]?only|not-a-real|sentinel)",
)


def is_code_file(filename: str) -> bool:
    return os.path.splitext(filename)[1].lower() in CODE_FILE_EXTENSIONS


def is_structural_code_value(value: str) -> bool:
    """True when an unquoted value in a code file is syntactic code, not a literal."""
    stripped = value.rstrip(",;)")
    if "(" in stripped:
        return True  # call expression: str(os.environ.get(...)), queryToken()
    if _INDEXED_ACCESS.match(stripped):
        return True  # indexer/generic bracket access: vocab[bestIndex], Optional[str]
    return bool(_IDENTIFIER_CHAIN.match(stripped))


_SCREAMING_SNAKE = re.compile(r"^[A-Z][A-Z0-9_]{10,}$")
_REGEX_LITERAL = re.compile(r"^/[^/]+/[a-z]*$")


def is_never_credential_shape(value: str) -> bool:
    """Composition-independent shapes that cannot be credentials regardless of quoting:

    - a single repeated character is zero-entropy by construction (`aaaa…` fixtures);
    - a regex literal `/^…$/` is pattern syntax, never a token;
    - SCREAMING_SNAKE values are environment-variable/constant names
      (`EXA_API_KEY_ENV = "HUB_ASSISTANT_EXA_API_KEY"`) - real credentials are never
      valid C-constant identifiers.
    """
    stripped = value.rstrip(",;)\"\'")
    if len(stripped) >= 12 and len(set(stripped)) == 1:
        return True
    if _REGEX_LITERAL.match(stripped):
        return True
    return bool(_SCREAMING_SNAKE.match(stripped))


def inside_string_literal(content: str, position: int) -> bool:
    """Heuristic: odd number of unescaped quotes before position means we are inside
    a single-line string literal (covers `conn = "Server=x;Password=..."`)."""
    prefix = content[:position]
    return prefix.count('"') % 2 == 1 or prefix.count("'") % 2 == 1


def scan_added_line(content: str, filename: str) -> list[str]:
    """Return finding type names for one added line. Empty list = clean."""
    findings: list[str] = []

    for name, pattern in SPECIALIZED:
        for match in pattern.finditer(content):
            if not ALLOWLIST.search(match.group(0)):
                findings.append(name)
                break

    for match in BEARER[1].finditer(content):
        value = match.group(1).rstrip(",;)\"'")
        if not ALLOWLIST.search(value):
            findings.append(BEARER[0])
            break

    for match in GENERIC[1].finditer(content):
        quote = match.group("quote")
        value = match.group("value").rstrip(",;)")
        if ALLOWLIST.search(value):
            continue
        if is_never_credential_shape(value):
            continue
        if not quote and inside_string_literal(content, match.start()):
            # `Password=...` inside a connection-string literal: the value is data
            # even though no quote directly precedes it.
            quote = '"'
        if not quote and is_code_file(filename) and is_structural_code_value(value):
            continue
        findings.append(GENERIC[0])
        break

    return findings


def redact(line: str) -> str:
    # Keep the shape of the line but blank out anything after typical secret separators.
    out = re.sub(r"([=:]\s*['\"]?)([^\s'\"]{4})[^\s'\"]*", r"\1\2…<redacted>", line)
    return out[:160]


def scan_diff_lines(lines: list[str]) -> list[str]:
    findings: list[str] = []
    current_file = ""
    inner_file = ""
    for line in lines:
        if line.startswith("+++ b/"):
            current_file = line[6:]
            inner_file = ""
            continue
        if not line.startswith("+"):
            continue
        if line.startswith("+++"):
            # Nested diff: a .patch/.diff file added by this diff is itself a
            # unified diff. Its inner file header appears here as '++++ b/target'
            # (outer '+' prefix + inner '+++ b/'). Track it so hunk content is
            # classified by the language of the file being patched - TypeScript
            # hunks get code rules, a patched .env still gets data rules.
            if current_file.endswith((".patch", ".diff")) and line.startswith("++++ b/"):
                inner_file = line[7:]
            continue
        content = line[1:]
        if current_file.endswith((".patch", ".diff")) and inner_file:
            effective_file = inner_file
        else:
            effective_file = current_file
        for name in scan_added_line(content, effective_file):
            findings.append(f"{current_file}: {name}: {redact(content)}")
            break  # one finding per line is enough signal; every match was evaluated
    return findings


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: check_secrets_diff.py <diff-file>", file=sys.stderr)
        return 2
    with open(sys.argv[1], encoding="utf-8", errors="replace") as fh:
        lines = fh.read().splitlines()

    findings = scan_diff_lines(lines)
    if findings:
        print(f"secret scan: {len(findings)} potential finding(s) — verify before merging")
        for item in findings[:30]:
            print("  " + item)
        return 1
    print("secret scan: no findings")
    return 0


if __name__ == "__main__":
    sys.exit(main())
