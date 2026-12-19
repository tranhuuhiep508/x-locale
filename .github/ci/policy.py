"""Inspect untrusted changes as data. Never import or run PR code."""

import hashlib
import html
import os
import re
import subprocess

SENSITIVE = re.compile(
    r"auth|permission|role|token|secret|api.key|alembic|migration|publish|import|"
    r"delete|revert|undo|cli-js/src/|\.github/|conftest|playwright.config|vitest.config",
    re.IGNORECASE,
)
JS_RULE = re.compile(
    r"\b(?:test|describe|it|suite)(?:\.\w+)*\.(?:only|skip|skipIf|runIf|fixme|todo)\b|"
    r"\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(|"
    r"@ts-nocheck|eslint-disable(?:-next-line|-line)?\s*(?:\*/)?$"
)
PY_RULE = re.compile(
    r"(?:^|@|\s)pytest\.(?:mark\.)?(?:skip|skipif|xfail)\b|"
    r"#\s*(?:noqa|type:\s*ignore|pragma:\s*no cover)\s*$|#\s*ruff:\s*noqa"
)
TEST = re.compile(r"^\s*(?:async )?def test_|^\s*(?:test|it|describe)\s*\(")


def git(*args):
    return subprocess.check_output(["git", *args]).decode(errors="replace")


def main():
    base, head = os.environ["BASE"], os.environ["HEAD"]
    revision = f"{base}...{head}"
    paths = git("diff", "--no-renames", "--name-only", "-z", revision).split("\0")[:-1]
    failures = []
    print("### Focused review")
    print(
        "Changed areas:",
        ", ".join(
            sorted(
                {p.split("/")[0] for p in paths}
                & {"backend", "frontend", "cli-js", "e2e", "docs", ".github"}
            )
        )
        or "shared",
    )
    for path in paths:
        flags = []
        if SENSITIVE.search(path):
            flags.append("sensitive")
        if path.endswith((".py", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs")):
            patch = git(
                "--literal-pathspecs",
                "diff",
                "--no-renames",
                "-U0",
                revision,
                "--",
                path,
            )
            if any(
                line.startswith("-") and TEST.search(line[1:])
                for line in patch.splitlines()
            ):
                flags.append("removed or edited tests")
            rule = PY_RULE if path.endswith(".py") else JS_RULE
            if any(
                line.startswith("+") and rule.search(line[1:])
                for line in patch.splitlines()
            ):
                flags.append("new test or validation suppression")
                failures.append(path)
            if re.search(
                r"^\+.*\b(?:delete|publish|authorize|has_permission|require_admin)\b",
                patch,
                re.MULTILINE | re.IGNORECASE,
            ):
                flags.append("sensitive operation")
        if flags:
            url = f"{os.environ['GITHUB_SERVER_URL']}/{os.environ['GITHUB_REPOSITORY']}/pull/{os.environ['PR']}/files"
            label = html.escape(path).replace("\n", " ").replace("`", "&#96;")
            print(f"- [`{label}`]({url}#diff-{digest(path)}) — {', '.join(flags)}")
    print(f"\nValidation suppressions detected in {len(failures)} files.")
    if failures:
        raise SystemExit(
            "Remove new suppressions or obtain a reviewed change to the CI policy."
        )


def digest(path):
    return hashlib.sha256(path.encode()).hexdigest()


if __name__ == "__main__":
    main()
