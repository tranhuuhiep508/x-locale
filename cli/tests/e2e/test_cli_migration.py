"""Switch implementations without rewriting config, files, or the push index."""

import os

import pytest

from .support import combined_output, create_test_project, run_locale, write_json

pytestmark = [
    pytest.mark.e2e,
    pytest.mark.skipif(os.environ.get("CLI_E2E_RUNTIME") != "node", reason="requires both CLIs"),
]


@pytest.mark.parametrize("layout", ["flat", "modular"])
@pytest.mark.parametrize("initializer", ["python", "node"])
def test_cross_runtime_push_index(
    workspace, api_base_url, admin_client, monkeypatch, layout, initializer
):
    project = create_test_project(admin_client, layout=layout)

    def run(runtime, *args):
        monkeypatch.setenv("CLI_E2E_RUNTIME", runtime)
        result = run_locale(workspace, *args)
        assert result.returncode == 0, combined_output(result)
        return result.stdout

    run(initializer, "init", "-u", api_base_url, "-k", project.api_key, "-y")
    config = workspace / ".x-locale/config.yaml"
    original = config.read_bytes()
    source = workspace / "locales" / ("auth/vi.json" if layout == "modular" else "vi.json")
    write_json(source, {"message": "Đăng nhập", "key/with/slash": " "})
    run("python", "push")
    assert "Nothing to push" in run("node", "push")
    write_json(source, {"message": "Sửa", "key/with/slash": " "})
    run("node", "push")
    assert "Nothing to push" in run("python", "push")
    run("python", "pull")
    expected = source.read_bytes()
    run("node", "pull")
    assert source.read_bytes() == expected
    assert config.read_bytes() == original
    assert "Nothing to push" in run("python", "push")
