"""Exercise the actual required-check shell steps with simulated GitHub job results."""

import os
import subprocess
from pathlib import Path

import yaml
from changes import ALL, SUITES

# Keep expectations independent of the workflow's needs and conditions.
GATES = {
    "ci": {
        "backend-quality": {"backend": "backend", "backend-benchmark": "benchmark"},
        "frontend-quality": {
            "frontend": "frontend",
            "policy": None,
            "contract": "contract",
        },
    },
    "cli-e2e": {"cli-unit": {"node-cli": "cli"}, "cli-e2e": {"cli-e2e": "api"}},
    "e2e": {"e2e": {"e2e": "browser"}},
}


def verify(job, required):
    if job.get("if") != "always()" or set(job["needs"]) != {"changes", *required}:
        raise ValueError(f"Incorrect dependencies or condition for {job['name']}")
    for suites in [set(), *SUITES.values(), ALL]:
        expected = {"changes": "success"}
        for dep, suite in required.items():
            expected[dep] = "success" if not suite or suite in suites else "skipped"
        env = {
            "PATH": os.environ["PATH"],
            "GITHUB_STEP_SUMMARY": os.devnull,
            "SUITES": ",".join(sorted(suites)) or "docs",
        }
        for dep, wanted in expected.items():
            for result in ("success", "failure", "cancelled", "skipped"):
                command = job["steps"][0]["run"]
                for name, value in (expected | {dep: result}).items():
                    command = command.replace("${{ needs." + name + ".result }}", value)
                passed = (
                    subprocess.run(
                        ["bash", "-ec", command], env=env, timeout=5, check=False
                    ).returncode
                    == 0
                )
                if passed != (wanted == result):
                    raise ValueError(
                        f"{job['name']}: {dep}={result} for {env['SUITES']}"
                    )


if __name__ == "__main__":
    for workflow, gates in GATES.items():
        path = Path(__file__).parents[1] / "workflows" / f"{workflow}.yml"
        jobs = yaml.safe_load(path.read_text())["jobs"]
        for name, required in gates.items():
            (gate,) = [job for job in jobs.values() if job.get("name") == name]
            verify(gate, required)
