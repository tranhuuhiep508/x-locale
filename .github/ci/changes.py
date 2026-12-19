"""Classify a complete PR diff. Unrecognized inputs always select every suite."""

import os
import subprocess

ALL = {
    "frontend",
    "backend",
    "benchmark",
    "cli",
    "api",
    "browser",
    "contract",
    "dependencies",
}
SUITES = {
    "frontend": {"frontend", "browser", "contract"},
    "backend": {"backend", "benchmark", "api", "browser", "contract"},
    "cli-js": {"cli", "api", "browser"},
    "e2e": {"browser"},
}


def select(files):
    result = set()
    if not files:
        return ALL
    for path in files:
        root, _, name = path.partition("/")
        if path == "README.md" or (root == "docs" and name.endswith(".md")):
            continue
        if root not in SUITES or not name:
            return ALL
        result.update(SUITES[root])
        if name in {"package.json", "package-lock.json", "pyproject.toml", "uv.lock"}:
            result.add("dependencies")
    return result


def diff(base, head):
    # Treat renames as deletion + addition so both components are covered.
    raw = subprocess.check_output(
        ["git", "diff", "--name-only", "--no-renames", "-z", f"{base}...{head}", "--"]
    )
    return [os.fsdecode(p) for p in raw.split(b"\0") if p]


if __name__ == "__main__":
    suites = ALL
    if (
        os.getenv("GITHUB_EVENT_NAME") == "pull_request"
        and os.getenv("FORCE_FULL_CI") != "true"
    ):
        try:
            suites = select(diff(os.environ["BASE"], os.environ["HEAD"]))
        except (KeyError, subprocess.CalledProcessError) as error:
            print(f"::warning::Could not classify PR, running everything ({error})")
    chosen = ",".join(sorted(suites)) or "docs"
    print("Selected suites:", chosen)
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        print(f"suites={chosen}", file=output)
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
        print(f"### Selected suites\n{chosen}", file=summary)
