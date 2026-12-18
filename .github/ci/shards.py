"""Balance whole spec files, retaining Playwright's discovery and serial execution."""

import json
import sys
from pathlib import Path


def assign(weights):
    groups = [[] for _ in range(4)]
    loads = [0] * len(groups)
    for name in sorted(weights, key=lambda item: (-weights[item], item)):
        index = loads.index(min(loads))
        groups[index].append(name)
        loads[index] += weights[name]
    return groups


def specs(suite):
    yield from suite.get("specs", [])
    for nested in suite.get("suites", []):
        yield from specs(nested)


def timings(report):
    return {
        suite["file"]: sum(
            result["duration"]
            for spec in specs(suite)
            for test in spec["tests"]
            for result in test["results"]
        )
        for suite in report["suites"]
    }


def plan(report):
    history = json.loads(Path(__file__).with_name("durations.json").read_text())
    if report["errors"] or not report["suites"]:
        raise ValueError("Test discovery failed")
    weights = {}
    for suite in report["suites"]:
        name = suite["file"]
        if name in weights or "\n" in name or name.strip() != name:
            raise ValueError(f"Invalid or duplicate spec {name!r}")
        weights[name] = history.get(name, 2000 + 4000 * len(list(specs(suite))))
    return assign(weights)


def verify(discovery, selected, result):
    expected = sorted(
        spec["id"]
        for suite in discovery["suites"]
        if suite["file"] in selected
        for spec in specs(suite)
    )
    actual = sorted(spec["id"] for spec in specs(result))
    if not expected or actual != expected or result["stats"]["skipped"]:
        raise ValueError("Shard did not execute exactly the selected tests")


if __name__ == "__main__":
    data = json.load(sys.stdin)
    if sys.argv[1] == "verify":
        discovery = json.loads(Path(sys.argv[2]).read_text())
        verify(discovery, Path(sys.argv[3]).read_text().splitlines(), data)
    elif sys.argv[1] == "times":
        print(json.dumps(timings(data), indent=2, sort_keys=True))
    else:
        group = plan(data)[int(sys.argv[1]) - 1]
        if not group:
            raise SystemExit("Unexpected empty shard")
        print(*group, sep="\n")
