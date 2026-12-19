"""Report changed executable lines from a per-component LCOV file."""

import os
import re
import subprocess
import sys
from pathlib import Path


def changed_lines(base, path):
    patch = subprocess.check_output(
        ["git", "diff", "-U0", base, "HEAD", "--", path], text=True
    )
    lines = set()
    for start, size in re.findall(
        r"^@@ .*? \+(\d+)(?:,(\d+))? @@", patch, re.MULTILINE
    ):
        lines.update(range(int(start), int(start) + int(size or 1)))
    return lines


def report(base, source):
    total = covered = 0
    for line in source.splitlines():
        if line.startswith("SF:"):
            path = Path(line[3:]).resolve().relative_to(Path.cwd())
            changed = changed_lines(base, str(path))
        if line.startswith("DA:"):
            number, count, *_ = line[3:].split(",")
            if int(number) in changed:
                total += 1
                covered += int(count) > 0
    return covered, total


if __name__ == "__main__":
    hit, total = report(sys.argv[1], Path(sys.argv[2]).read_text())
    value = (
        f"{hit}/{total} ({hit / total:.1%})" if total else "no changed executable lines"
    )
    print(f"### {Path.cwd().name} changed-line coverage\n{value}")
    if total and hit / total < 0.8:
        print("Below the 80% target.")
        if os.environ.get("ENFORCE_COVERAGE") == "true":
            sys.exit(1)
