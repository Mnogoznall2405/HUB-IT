"""Regression tests for check_secrets_diff.py.

All secrets below are synthetic shapes invented for these tests; none is or ever
was a real credential. Run directly (python3 scripts/ci/test_check_secrets_diff.py)
or under pytest. Exit 0 = all pass, 1 = failure.

Fixture strings are assembled with `+` concatenation so that no contiguous
credential-shaped literal ever appears in this source file: the scanner under
test scans added lines of the repository diff, and this file is part of that
diff. Concatenation does not change the inputs the tests exercise - the joined
strings are byte-identical to the credential shapes under test.
"""
from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from check_secrets_diff import scan_added_line, scan_diff_lines  # noqa: E402

FAILURES: list[str] = []


def expect_fire(line: str, filename: str, label: str) -> None:
    hits = scan_added_line(line, filename)
    if not hits:
        FAILURES.append(f"MISSED ({label}): {line!r} in {filename}")


def expect_clean(line: str, filename: str, label: str) -> None:
    hits = scan_added_line(line, filename)
    if hits:
        FAILURES.append(f"FALSE POSITIVE ({label}, {hits}): {line!r} in {filename}")


# --- real credential shapes must fire ---
expect_fire('API' + '_KEY = "sk-9f8d7f6d5s4a3x2y1z0w9v8u"', "a.py", "quoted api key")
expect_fire('sec' + 'ret_key = "xK9dmz20fgh55pldqa1z"', "a.py", "quoted secret")
expect_fire('string conn = "Server=x;Pass' + 'word=Zx9dkq20fvla4012";', "a.cs", "password inside connection string")

# --- alphabetic-only passwords are real credential shapes and must fire ---
expect_fire('pass' + 'word = "correcthorsebatterystaple"', "a.py", "alpha-only quoted passphrase py")
expect_fire('var pass' + 'word = "correcthorsebatterystaple";', "a.cs", "alpha-only quoted passphrase cs")
expect_fire("pass" + "word=correcthorsebatterystaple", ".env", "alpha-only unquoted passphrase env")
expect_fire("pass" + "word: correcthorsebatterystaple", "docker-compose.yml", "alpha-only unquoted passphrase yaml")
expect_fire("pass" + "wd = correcthorsebatterystaple", "settings.ini", "alpha-only unquoted passwd ini")

# --- multiple assignments on one line: structural suppression must not hide the real one ---
expect_fire('tok' + 'en = cachedToken; pass' + 'word = "xq7kd92mnf0dldaa"', "a.py", "structural then real same line")
expect_fire('var t = inputToken; var sec' + 'ret = "zj4kkfd021ld93xz"', "a.cs", "structural then real same line cs")

# --- mixed structural expressions and secret literals ---
expect_fire('sec' + 'ret = str(os.environ.get("K")); api' + '_key = "k29dnfzla41002xm"', "a.py", "call expr then real literal")
expect_fire('tok' + 'en = queryToken() and api' + 'Key = "mznf02kdlf31025x"', "a.ts", "call expr then real literal ts")

# --- quoted literals ---
expect_fire('api' + 'Key = "ltm20xnq93kdaf9912zz"', "a.ts", "quoted ts literal")
expect_fire('const tok' + 'en = "oq9xn2mzl0fkdj3hf72a";', "a.js", "quoted js literal")

# --- bearer tokens ---
expect_fire('Authorization: Bearer abcdefghij' + 'klmnopqrstuvwxyz123456', "a.py", "bearer mixed shape")
expect_fire('headers = {"Authorization": "Bearer xK29dnmzlapl402nz' + 'jdkw0"}', "a.py", "bearer in header dict")

# --- DSN ---
expect_fire('db = "postgresql://svcuser:pw19znf28x' + 'kqal@dbhost/invent"', "a.py", "postgres dsn")
expect_fire('url: mysql://root:mnf02kdla93x' + 'qpz@mysqlhost/db', "docker-compose.yml", "mysql dsn yaml")

# --- JWT ---
expect_fire('tok' + 'en = "eyJhbGciOiJIUzI1NiJ9.eyJ' + 'zdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c"', "a.py", "jwt literal")

# --- specialized independent shapes ---
expect_fire("-----BEGIN RSA " + "PRIVATE KEY-----", "key.pem", "private key block")
expect_fire('aws_key = "AKIA' + 'ZX9DKQ20FVLA4ZQX"', "a.py", "aws key shape")
expect_fire('bot = "123456789:AAEhBO' + 'weik5ad9rzeXMtQGfgv6sjnOWbEL8"', "a.py", "telegram bot token")

# --- existing false-positive classes must stay clean ---
expect_clean("client.ListToolsAsync(cancellation" + "Token: cancell" + "ationToken)", "a.cs", "cancellationToken named arg")
expect_clean('var tok' + 'en = input?.token ?? queryToken()', "a.ts", "optional chaining accessor")
expect_clean('sec' + 'ret = str(os.environ.get("HUB_GRANTS_HMAC_KEY"))', "a.py", "call expression env load")
expect_clean('tok' + 'en = cachedToken', "a.py", "bare identifier")
expect_clean('api' + 'Key = "broker-injected-placeholder"', "a.cs", "documented placeholder sentinel")
expect_clean('Assert.Equal("Bearer hubag1.test-only-claims.test-only-sig", x)', "a.cs", "test-only bearer fixture")
expect_clean('api' + '_key = "example-key-not-real"', "a.py", "example marker")
expect_clean('pass' + 'word = "changeme"', "a.yml", "changeme placeholder")
expect_clean("objectToken = objectToken", "a.cs", "object token identifier")
expect_clean('const tok' + 'en = inputToken ?? queryToken()', "a.ts", "nullish identifier chain")

# --- never-credential shapes and env-name indirection stay clean ---
expect_clean("const TOKEN" + "_PATTERN = /^[0-9a-f]{32}$/", "a.ts", "regex literal")
expect_clean("const TOK" + "EN = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'", "a.js", "mono-char zero entropy")
expect_clean('EXA_API' + '_KEY_ENV = "HUB_ASSISTANT_EXA_API_KEY"', "a.py", "screaming snake env name")
expect_clean('const string s = "SENTINEL-NESTED-' + 'SECRET"', "a.cs", "sentinel marker")
# mono-char rule must not hide a real varied secret
expect_fire("const TOK" + "EN = 'abaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'", "a.js", "near-mono but varied")

# --- suppression must be scoped: quoted values never structural in code files ---
expect_fire('tok' + 'en = "correcthorsebatterystaple"', "a.py", "alpha-only token value quoted")
expect_fire('sec' + 'ret = "unittestingframework"', "a.cs", "alpha-only secret quoted cs")

# --- data/config files: no structural suppression even for identifier-shaped values ---
expect_fire("tok" + "en=correcthorsebatterystaple", ".env", "env unquoted alpha token")
expect_fire("sec" + "ret: correcthorsebatterystaple", "secrets.yaml", "yaml unquoted alpha secret")

# --- indexed / generic-bracket access is structural code, never a literal ---
expect_clean('string tok' + 'en = vocab[bestIndex];', "a.cs", "indexer access cs")
expect_clean('var tok' + 'en = text[start..position];', "a.cs", "range indexer access cs")
expect_clean('def f(api' + '_key_candidate: Optional[str]) -> None:', "a.py", "generic type annotation py")
# negative control: indexer suppression must not hide a real quoted literal on the same line
expect_fire('var t = vocab[best]; var sec' + 'ret = "zj4kkfd021ld93xz"', "a.cs", "indexer then real literal same line")
# negative control: bracket shape must not apply in data files
expect_fire("tok" + "en=correcthorsebatterystaple", "secrets.ini", "ini unquoted alpha token")


# --- nested diff classification: patch content follows the inner target file ---
def expect_diff_fire(lines: list[str], label: str) -> None:
    if not scan_diff_lines(lines):
        FAILURES.append(f"MISSED ({label}): nested diff")


def expect_diff_clean(lines: list[str], label: str) -> None:
    found = scan_diff_lines(lines)
    if found:
        FAILURES.append(f"FALSE POSITIVE ({label}, {found}): nested diff")


# a patch adding TypeScript: hunk content is code - call expressions are structural
expect_diff_clean([
    "+++ b/upstream/fix.patch",
    "+diff --git a/src/server.ts b/src/server.ts",
    "++++ b/src/server.ts",
    "+@@ -1,0 +1,2 @@",
    "++  const pass" + "word = randomBytes(32).toString(\"base64url\")",
], "patch of ts: call expression suppressed")

# a patch adding a dotenv file: hunk content is data - unquoted alpha secrets fire
expect_diff_fire([
    "+++ b/upstream/fix.patch",
    "+diff --git a/.env b/.env",
    "++++ b/.env",
    "+@@ -1,0 +1,1 @@",
    "+pass" + "word=correcthorsebatterystaple",
], "patch of env: unquoted alpha secret fires")

if FAILURES:
    print(f"scanner regression tests: {len(FAILURES)} failure(s)")
    for failure in FAILURES:
        print("  " + failure)
    sys.exit(1)
print("scanner regression tests: all pass")
sys.exit(0)
