"""``loc sync`` — push then pull in one step."""

from x_locale_cli.client import api_client
from x_locale_cli.commands.options import (
    LayoutOption,
    LocalesOption,
    OutputDirOption,
    StageOption,
)
from x_locale_cli.config import runtime_config
from x_locale_cli.ops import _pull_translations, _push_strings, finish_sync
from x_locale_cli.report import print_phase, print_report_header
from x_locale_cli.workspace import workspace_write_lock


def sync(
    output_dir: OutputDirOption = None,
    layout: LayoutOption = None,
    stage: StageOption = None,
    locales: LocalesOption = None,
) -> None:
    """Push base-language strings then pull all translations (push + pull)."""
    config = runtime_config(output_dir=output_dir, layout=layout, stage=stage, locales=locales)
    with workspace_write_lock(), api_client(config) as client:
        print_report_header("Sync", [config.layout.value, config.stage.value])
        print_phase("Push")
        _push_strings(config, client=client)
        print_phase("Pull")
        pulled = _pull_translations(config, client=client)
        finish_sync(config, export=pulled.export, state=pulled.state)
