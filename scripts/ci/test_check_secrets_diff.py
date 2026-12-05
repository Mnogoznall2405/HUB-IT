"""Regression tests for check_secrets_diff.py.

All secrets below are synthetic shapes invented for these tests; none is or ever
was a real credential. Run directly (python3 scripts/ci/test_check_secrets_diff.py)
or under pytest. Exit 0 = all pass, 1 = failure.
"""
from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from check_secrets_diff import scan_added_line  # noqa: E402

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
expect_fire('API_KEY = "sk-9f8d7f6d5s4a3x2y1z0w9v8u"', "a.py", "quoted api key")
expect_fire('secret_key = "xK9dmz20fgh55pldqa1z"', "a.py", "quoted secret")
expect_fire("string conn = \"Server=x;Password=Zx9dkq20fvla4012\";", "a.cs", "password inside connection string")

# --- alphabetic-only passwords are real credential shapes and must fire ---
expect_fire('password = "correcthorsebatterystaple"', "a.py", "alpha-only quoted passphrase py")
expect_fire('var password = "correcthorsebatterystaple";', "a.cs", "alpha-only quoted passphrase cs")
expect_fire("password=correcthorsebatterystaple", ".env", "alpha-only unquoted passphrase env")
expect_fire("password: correcthorsebatterystaple", "docker-compose.yml", "alpha-only unquoted passphrase yaml")
expect_fire("passwd = correcthorsebatterystaple", "settings.ini", "alpha-only unquoted passwd ini")

# --- multiple assignments on one line: structural suppression must not hide the real one ---
expect_fire('token = cachedToken; password = "xq7kd92mnf0dldaa"', "a.py", "structural then real same line")
expect_fire('var t = inputToken; var secret = "zj4kkfd021ld93xz"', "a.cs", "structural then real same line cs")

# --- mixed structural expressions and secret literals ---
expect_fire('secret = str(os.environ.get("K")); api_key = "k29dnfzla41002xm"', "a.py", "call expr then real literal")
expect_fire('token = queryToken() and apiKey = "mznf02kdlf31025x"', "a.ts", "call expr then real literal ts")

# --- quoted literals ---
expect_fire("apiKey = \"ltm20xnq93kdaf9912zz\"", "a.ts", "quoted ts literal")
expect_fire("const token = \"oq9xn2mzl0fkdj3hf72a\";", "a.js", "quoted js literal")

# --- bearer tokens ---
expect_fire('Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456', "a.py", "bearer mixed shape")
expect_fire('headers = {"Authorization": "Bearer xK29dnmzlapl402nzjdkw0"}', "a.py", "bearer in header dict")

# --- DSN ---
expect_fire('db = "postgresql://svcuser:pw19znf28xkqal@dbhost/invent"', "a.py", "postgres dsn")
expect_fire('url: mysql://root:mnf02kdla93xqpz@mysqlhost/db', "docker-compose.yml", "mysql dsn yaml")

# --- JWT ---
expect_fire('token = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c"', "a.py", "jwt literal")

# --- specialized independent shapes ---
expect_fire("-----BEGIN RSA PRIVATE KEY-----", "key.pem", "private key block")
expect_fire('aws_key = "AKIAZX9DKQ20FVLA4ZQX"', "a.py", "aws key shape")
expect_fire('bot = "123456789:AAEhBOweik5ad9rzeXMtQGfgv6sjnOWbEL8"', "a.py", "telegram bot token")

# --- existing false-positive classes must stay clean ---
expect_clean("client.ListToolsAsync(cancellationToken: cancellationToken)", "a.cs", "cancellationToken named arg")
expect_clean('var token = input?.token ?? queryToken()', "a.ts", "optional chaining accessor")
expect_clean('secret = str(os.environ.get("HUB_GRANTS_HMAC_KEY"))', "a.py", "call expression env load")
expect_clean('token = cachedToken', "a.py", "bare identifier")
expect_clean('apiKey = "broker-injected-placeholder"', "a.cs", "documented placeholder sentinel")
expect_clean('Assert.Equal("Bearer hubag1.test-only-claims.test-only-sig", x)', "a.cs", "test-only bearer fixture")
expect_clean('api_key = "example-key-not-real"', "a.py", "example marker")
expect_clean('password = "changeme"', "a.yml", "changeme placeholder")
expect_clean("objectToken = objectToken", "a.cs", "object token identifier")
expect_clean('const token = inputToken ?? queryToken()', "a.ts", "nullish identifier chain")

# --- never-credential shapes and env-name indirection stay clean ---
expect_clean("const TOKEN_PATTERN = /^[0-9a-f]{32}$/", "a.ts", "regex literal")
expect_clean("const TOKEN = \'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\'", "a.js", "mono-char zero entropy")
expect_clean('EXA_API_KEY_ENV = "HUB_ASSISTANT_EXA_API_KEY"', "a.py", "screaming snake env name")
expect_clean('const string s = "SENTINEL-NESTED-SECRET"', "a.cs", "sentinel marker")
# mono-char rule must not hide a real varied secret
expect_fire('const TOKEN = \'abaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\'', "a.js", "near-mono but varied")

# --- suppression must be scoped: quoted values never structural in code files ---
expect_fire('token = "correcthorsebatterystaple"', "a.py", "alpha-only token value quoted")
expect_fire('secret = "unittestingframework"', "a.cs", "alpha-only secret quoted cs")

# --- data/config files: no structural suppression even for identifier-shaped values ---
expect_fire("token=correcthorsebatterystaple", ".env", "env unquoted alpha token")
expect_fire("secret: correcthorsebatterystaple", "secrets.yaml", "yaml unquoted alpha secret")

if FAILURES:
    print(f"scanner regression tests: {len(FAILURES)} failure(s)")
    for failure in FAILURES:
        print("  " + failure)
    sys.exit(1)
print("scanner regression tests: all pass")
sys.exit(0)
