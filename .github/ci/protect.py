"""Apply branch protection after the repository owner has verified reviewer access."""

import argparse
import json
import subprocess

REPO = "tranhuuhiep508/x-locale"
RULESET = f"repos/{REPO}/rulesets/21000012"
CHECKS = {"frontend-quality", "backend-quality", "cli-unit", "cli-e2e", "e2e"}


def read(endpoint):
    return json.loads(subprocess.check_output(["gh", "api", endpoint]))


def configure(current, owners):
    if (
        current["name"] != "master"
        or current["target"] != "branch"
        or current["enforcement"] != "active"
        or current["bypass_actors"]
        or current["conditions"]["ref_name"]
        != {"include": ["~DEFAULT_BRANCH"], "exclude": []}
    ):
        raise ValueError("Unexpected ruleset. Review it manually.")
    payload = {
        key: current[key]
        for key in (
            "name",
            "target",
            "enforcement",
            "conditions",
            "rules",
            "bypass_actors",
        )
    }
    rules = {rule["type"]: rule for rule in payload["rules"]}
    status = rules["required_status_checks"]["parameters"]
    if not CHECKS.issubset(
        check["context"] for check in status["required_status_checks"]
    ):
        raise ValueError("Missing required checks")
    status["strict_required_status_checks_policy"] = True
    if owners:
        review = rules.get("pull_request")
        if not review:
            review = {
                "type": "pull_request",
                "parameters": {
                    "required_approving_review_count": 0,
                    "require_last_push_approval": False,
                    "required_review_thread_resolution": False,
                    "allowed_merge_methods": ["merge", "squash", "rebase"],
                },
            }
            payload["rules"].append(review)
        review["parameters"].update(
            require_code_owner_review=True, dismiss_stale_reviews_on_push=True
        )
    return payload


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--owners", action="store_true")
    args = parser.parse_args()
    payload = configure(read(RULESET), args.owners)
    if args.owners:
        import base64

        content = read(f"repos/{REPO}/contents/.github/CODEOWNERS?ref=master")
        writers = {
            "@" + c["login"]
            for c in read(f"repos/{REPO}/collaborators?per_page=100")
            if c["permissions"]["push"] and c["type"] == "User"
        }
        lines = [
            line.split()
            for line in base64.b64decode(content["content"]).decode().splitlines()
            if line.strip() and not line.startswith("#")
        ]
        if not lines or any(len(writers.intersection(row[1:])) < 2 for row in lines):
            raise SystemExit(
                "Each ownership rule needs two eligible maintainers on master."
            )
    print(json.dumps(payload, indent=2))
    if args.apply:
        subprocess.run(
            ["gh", "api", "--method", "PUT", RULESET, "--input", "-"],
            input=json.dumps(payload),
            check=True,
            text=True,
        )
