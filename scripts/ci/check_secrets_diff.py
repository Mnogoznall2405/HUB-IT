"""Secret scan on added lines of a diff. Findings are redacted in output.

Usage: python scripts/ci/check_secrets_diff.py <unified-diff-file>
Exit 0 = no findings, 1 = potential secrets found.

Pinpoint exceptions: `.github/ci/secret-scan-exceptions.tsv` (repo-root relative)
may list `<exact-file-path>\t<exact-regex-match>` pairs, one per line, `#` comments
allowed. A finding is suppressed only when BOTH the file path and the exact regex
match text equal an entry — any edit to the matched code invalidates the exception
and the finding resurfaces. Every suppression is printed for transparency.
"""
from __future__ import annotations

import os
import re
import sys

PATTERNS = [
    ("private key block", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY")),
    ("aws access key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("generic api token assignment", re.compile(r"(?i)(api[_-]?key|secret|token|password|passwd|pwd)\s*[:=]\s*['\"]?([^\s'\"]{12,})")),
    ("bearer token literal", re.compile(r"(?i)bearer\s+[a-z0-9_\-.]{20,}")),
    ("jwt literal", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b")),
    ("postgres/mysql dsn with password", re.compile(r"(?i)(postgres(?:ql)?|mysql|mongodb)://[^\s:@/]+:[^\s@/]+@")),
    ("telegram bot token", re.compile(r"\b\d{8,10}:[A-Za-z0-9_-]{35}\b")),
]

# Placeholders and documented dummy values that must not fire.
ALLOWLIST = re.compile(
    r"(?i)(example|placeholder|dummy|changeme|change-me|xxxxx|yyyyy|<[a-z_]+>|\$\{|\%\(|\.\.\.|test[_-]?only|not-a-real)",
)

EXCEPTIONS_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".github", "ci", "secret-scan-exceptions.tsv")


def load_exceptions() -> dict[tuple[str, str], str]:
    """(file, exact-match) -> justification, parsed from the pinpoint exceptions TSV."""
    out: dict[tuple[str, str], str] = {}
    try:
        with open(EXCEPTIONS_PATH, encoding="utf-8") as fh:
            for raw in fh:
                line = raw.rstrip("\n")
                if not line or line.startswith("#"):
                    continue
                parts = line.split("\t")
                if len(parts) < 2:
                    continue
                justification = parts[2] if len(parts) > 2 else ""
                out[(parts[0], parts[1])] = justification
    except FileNotFoundError:
        pass
    return out


def redact(line: str) -> str:
    # Keep the shape of the line but blank out anything after typical secret separators.
    out = re.sub(r"([=:]\s*['\"]?)([^\s'\"]{4})[^\s'\"]*", r"\1\2…<redacted>", line)
    return out[:160]


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: check_secrets_diff.py <diff-file>", file=sys.stderr)
        return 2
    with open(sys.argv[1], encoding="utf-8", errors="replace") as fh:
        lines = fh.read().splitlines()

    exceptions = load_exceptions()

    findings: list[str] = []
    suppressed: list[str] = []
    current_file = ""
    for line in lines:
        if line.startswith("+++ b/"):
            current_file = line[6:]
            continue
        if not line.startswith("+") or line.startswith("+++"):
            continue
        content = line[1:]
        if ALLOWLIST.search(content):
            continue
        for name, pattern in PATTERNS:
            m = pattern.search(content)
            if m:
                key = (current_file, m.group(0))
                if key in exceptions:
                    suppressed.append(f"{current_file}: {name}: {redact(content)} [exception: {exceptions[key]}]")
                else:
                    findings.append(f"{current_file}: {name}: {redact(content)}")
                break

    for item in suppressed:
        print("suppressed pinpoint exception: " + item)
    if findings:
        print(f"secret scan: {len(findings)} potential finding(s) — verify before merging")
        for item in findings[:30]:
            print("  " + item)
        return 1
    print(f"secret scan: no findings ({len(suppressed)} pinpoint exception(s) applied)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
