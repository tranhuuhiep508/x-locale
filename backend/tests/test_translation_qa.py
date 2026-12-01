"""Advisory translation QA: rules, proposal flows, and the read-only endpoint."""

from __future__ import annotations

from babel.core import Locale

from app.config import settings
from app.limits import TEXT_MAX_LENGTH
from app.services.translation_qa import (
    MAX_BRANCH_CHECKS,
    MAX_ISSUES,
    MAX_NESTING,
    MAX_WORK_CHARS,
    check_translation,
)
from tests.helpers import make_project, publish_strings


def _codes(source: str, translation: str, locale: str = "en") -> list[str]:
    return [issue.code for issue in check_translation(source, translation, locale)]


def test_placeholders_compare_name_and_count():
    issues = check_translation("Hello {name} {name} %s %1$s", "Bonjour {name} %s %s", "en")
    assert [(issue.code, issue.detail["token"], issue.detail["source_count"], issue.detail["translation_count"]) for issue in issues] == [
        ("placeholder_missing", "%1$s", 1, 0),
        ("placeholder_extra", "%s", 1, 2),
        ("placeholder_missing", "{name}", 2, 1),
    ]
    assert all(issue.severity == "error" for issue in issues)
    assert check_translation("'{name}'", "'{name}'", "en") == []
    assert _codes("{name}", "'{name}'") == ["placeholder_missing"]
    assert _codes("{count, plural, other {{name}}}", "{count, plural, other {x}}", "ja") == [
        "placeholder_missing"
    ]


def test_apostrophe_before_brace_quotes_the_placeholder():
    # ICU quotes a brace that follows '. L'{app} is the text L{app}, not {app}.
    issues = check_translation("{app}", "L'{app}", "fr")
    assert [(issue.code, issue.detail["token"], issue.detail["translation_count"]) for issue in issues] == [
        ("placeholder_missing", "{app}", 0)
    ]
    assert check_translation("{app}", "L''{app}", "fr") == []
    assert check_translation("{app}", "L’{app}", "fr") == []


def test_icu_invalid_syntax():
    issues = check_translation("Hello {name}", "Hello {name", "en")
    # The unclosed brace is a syntax error and, because placeholder checks no
    # longer wait for a successful parse, a missing {name} as well.
    assert [issue.code for issue in issues] == ["icu_syntax", "placeholder_missing"]
    assert issues[0].severity == "error"
    assert issues[0].start == 11
    assert issues[0].detail["side"] == "translation"
    assert "EXPECT_ARGUMENT_CLOSING_BRACE" in issues[0].message
    assert issues[1].detail["token"] == "{name}"


def test_icu_missing_other_branch():
    plural = check_translation(
        "{count, plural, one {# item} other {# items}}",
        "{count, plural, one {# élément}}",
        "en",
    )
    assert [(issue.code, issue.detail["kind"], issue.detail["name"]) for issue in plural] == [
        ("icu_other", "plural", "count")
    ]
    select = check_translation(
        "{gender, select, male {he} other {they}}",
        "{gender, select, male {il}}",
        "en",
    )
    assert [(issue.code, issue.detail["kind"]) for issue in select] == [("icu_other", "select")]


def test_icu_variable_names_match_source():
    issues = check_translation(
        "{count, plural, one {#} other {#}} {gender, select, other {they}}",
        "{n, plural, one {#} other {#}} {g, select, other {they}}",
        "en",
    )
    assert [
        (issue.detail["kind"], issue.detail["name"], issue.detail["translation_count"])
        for issue in issues
    ] == [
        ("plural", "count", 0),
        ("plural", "n", 1),
        ("select", "g", 1),
        ("select", "gender", 0),
    ]
    assert {issue.code for issue in issues} == {"icu_variable"}


def test_icu_plural_categories_come_from_babel():
    source = "{count, plural, one {#} other {#}}"
    only_other = "{count, plural, other {#}}"
    for locale in ("ru", "ar"):
        missing = {
            issue.detail["category"]
            for issue in check_translation(source, only_other, locale)
            if issue.code == "icu_plural"
        }
        assert missing == set(Locale.parse(locale).plural_form.tags)
    complete = "{count, plural, one {#} few {#} many {#} other {#}}"
    assert "icu_plural" not in _codes(source, complete, "ru")
    ordinal = "{n, selectordinal, other {#th}}"
    missing_ordinal = {
        issue.detail["category"]
        for issue in check_translation(ordinal, ordinal, "en")
        if issue.code == "icu_plural"
    }
    assert missing_ordinal == set(Locale.parse("en").ordinal_form.tags)
    assert _codes(only_other, only_other, "zz") == []


def test_html_markup():
    broken = check_translation("<b>Hi</b>", "<b>Hi</i>", "en")
    assert broken[0].code == "html_broken"
    assert broken[0].severity == "error"
    assert "does not match" in broken[0].message
    missing = check_translation("<b>Hi</b>", "Hi", "en")
    assert missing[0].code == "html_mismatch"
    assert missing[0].detail == {"tag": "b", "source_count": 1, "translation_count": 0}
    extra = check_translation("Hi", "<i>Hi</i>", "en")
    assert extra[0].detail["tag"] == "i"
    assert extra[0].detail["translation_count"] == 1
    assert check_translation("a<br>b", "a<br/>b", "en") == []
    dropped = check_translation(
        '<a href="{url}">Save {name}</a>',
        '<a href="{url}">Sauver</a>',
        "fr",
    )
    assert [issue.code for issue in dropped] == ["placeholder_missing"]
    assert dropped[0].detail["token"] == "{name}"


def test_length_is_a_warning():
    assert check_translation("Hi", "x" * 42, "en") == []
    issues = check_translation("Hi", "x" * 43, "en")
    assert [(issue.code, issue.severity, issue.detail) for issue in issues] == [
        ("length", "warning", {"length": 43, "limit": 42})
    ]


def test_double_brace_placeholders_are_not_icu_syntax():
    pairs = [
        ("Welcome back, {{ name }}!", "Bon retour, {{name}} !"),
        ("{{name}}", "{{ name }}"),
        ("{{ user.name }}", "{{user.name}}"),
        ("{{val, number}}", "{{val,number}}"),
        ("{{- name}}", "{{-name}}"),
        ("{{ 'KEY' | translate }}", "{{'KEY'|translate}}"),
        ("<b>{{ name }}</b>", "<b>{{name}}</b>"),
        ('<a href="{{ url }}">Save</a>', '<a href="{{url}}">Sauver</a>'),
    ]
    for source, translation in pairs:
        assert check_translation(source, translation, "fr") == [], (source, translation)
    assert _codes("{{ name }}", "Hello") == ["placeholder_missing"]
    assert _codes("Hello", "{{ extra }}") == ["placeholder_extra"]
    renamed = check_translation("Hi {{ name }}", "Hi {{ user }}", "en")
    assert {issue.detail["token"] for issue in renamed} == {"{{name}}", "{{user}}"}
    broken = check_translation("Hi {{ name }}", "Hi {{ name }", "en")
    assert [issue.code for issue in broken] == ["icu_syntax", "placeholder_missing"]
    assert broken[0].start == 3
    assert "unclosed {{ placeholder" in broken[0].message
    assert _codes("Hi {{name}} %d", "Hi {{name}}") == ["placeholder_missing"]
    href = check_translation(
        '<a href="{{ url }}">x</a>',
        '<a href="{url}">x</a>',
        "en",
    )
    assert {issue.detail["token"] for issue in href} == {"{{url}}", "{url}"}


def test_double_brace_mixes_with_icu_plurals():
    source = "Hello {{ name }}, {count, plural, one {# item} other {# items}}"
    translation = "Bonjour {{name}}, {count, plural, one {# élément} other {# éléments}}"
    assert check_translation(source, translation, "fr") == []
    dropped = check_translation(
        source,
        "Bonjour, {count, plural, one {# élément} other {# éléments}}",
        "fr",
    )
    assert [issue.code for issue in dropped] == ["placeholder_missing"]
    assert dropped[0].detail["token"] == "{{name}}"
    nested = "{count, plural, one {Hello {{name}}} other {#}}"
    assert check_translation(nested, nested.replace("Hello", "Bonjour"), "fr") == []
    # The option brace in other {{name}} is ICU, not an ngx placeholder.
    assert _codes("{count, plural, other {{name}}}", "{count, plural, other {x}}", "ja") == [
        "placeholder_missing"
    ]


def test_plural_expansion_compares_each_branch_instead_of_total_counts():
    for token in ("{name}", "{{name}}", "%s", "<b>#</b>", '<a href="{{url}}">#</a>'):
        source = "{n, plural, other {" + token + " mục}}"
        english = "{n, plural, one {" + token + " item} other {" + token + " items}}"
        assert check_translation(source, english, "en") == [], token
        assert check_translation(english, source, "vi") == [], token

    for token in ("{name}", "{{name}}"):
        source = "{n, plural, other {" + token + " " + token + "}}"
        translation = "{n, plural, one {" + token + "} other {" + token + " " + token + "}}"
        issues = check_translation(source, translation, "en")
        assert [issue.code for issue in issues] == ["placeholder_missing"]
        assert issues[0].detail == {"token": token, "source_count": 2, "translation_count": 1}


def test_plural_expansion_checks_nested_branches_and_outer_placeholders():
    source = "{{user}} {n, plural, other {{g, select, other {<b>{name}</b>}}}}"
    translation = "{{user}} {n, plural, one {{g, select, other {<b>{name}</b>}}} other {{g, select, other {<b>{name}</b>}}}}"
    assert check_translation(source, translation, "en") == []
    assert "placeholder_missing" in _codes(source, translation.replace("{{user}} ", ""))
    assert "html_mismatch" in _codes(source, translation.replace("<b>{name}</b>", "{name}", 1))


def test_plural_reduction_does_not_compare_removed_categories_with_other():
    for token in ("{n}", "{{n}}", "<b>#</b>"):
        source = "{n, plural, one {One item} other {" + token + " items}}"
        translation = "{n, plural, other {" + token + "個}}"
        assert check_translation(source, translation, "ja") == [], token
        assert "placeholder_missing" in _codes(
            source.replace(token, "{name}"), "{n, plural, other {項目}}", "ja"
        )

    # Exact-number cases and select keys are not language-specific plural categories.
    for kind, selector in (("plural", "=0"), ("select", "male")):
        source = "{n, " + kind + ", " + selector + " {{name}} other {Items}}"
        translation = "{n, " + kind + ", other {Items}}"
        assert "placeholder_missing" in _codes(source, translation, "ja")


def test_plural_branches_preserve_icu_pound_quoting():
    for kind in ("plural", "selectordinal"):
        for body, translated in (
            ("'#{name}'", "'#{nom}'"),
            ("'#{name}' {actual}", "'#{nom}' {actual}"),
            ("'#{name}' {{actual}}", "'#{nom}' {{ actual }}"),
            ("<b class=\"item\">'# {name}'</b>", "<b class=\"item\">'# {nom}'</b>"),
            ("<a title=\"'#{name}'\">Item</a>", "<a title=\"'#{nom}'\">Article</a>"),
            ("'# {g, select, other {name}}'", "'# {g, select, other {nom}}'"),
            ("{g, plural, other {'#{name}'}}", "{g, plural, other {'#{nom}'}}"),
        ):
            source = "{n, " + kind + ", other {" + body + "}}"
            translation = "{n, " + kind + ", other {" + translated + "}}"
            assert check_translation(source, translation, "ja") == [], (kind, body)

    for token in ("{actual}", "{{actual}}"):
        source = "{n, plural, other {'#{literal}' " + token + "}}"
        translation = "{n, plural, other {'#{texte}'}}"
        issues = check_translation(source, translation, "ja")
        assert [issue.code for issue in issues] == ["placeholder_missing"]
        assert issues[0].detail["token"] == token


def test_plural_expansion_supports_russian_and_ordinals():
    for kind, locale, selectors in (
        ("plural", "ru", ("one", "few", "many", "other")),
        ("selectordinal", "en", ("one", "two", "few", "other")),
    ):
        source = "😀 {n, " + kind + ", other {{{name}}}}"
        translation = (
            "😀 {n, "
            + kind
            + ", "
            + " ".join(selector + " {{{name}}}" for selector in selectors)
            + "}"
        )
        assert not any(
            issue.severity == "error" for issue in check_translation(source, translation, locale)
        )
        assert check_translation(translation, source, "ja") == []


def test_plural_checks_keep_html_attribute_error_offsets():
    source = '{n, plural, other {<a href="{{url}}">#</a>}}'
    translation = '😀 {n, plural, one {<a href="{{url}">#</a>} other {<a href="{{url}}">#</a>}}'
    issues = check_translation(source, translation, "en")
    syntax = next(issue for issue in issues if issue.code == "icu_syntax")
    assert syntax.start == translation.index("{{url}")


def test_icu_skeleton_formats_are_preserved():
    for source, translation in (
        ("{price, number, ::currency/USD}", "{price, number, ::currency/EUR}"),
        ("{date, date, ::yyyyMMdd}", "{date, date, ::yyyy}"),
        ("{time, time, ::HHmm}", "{time, time, ::HH}"),
    ):
        assert check_translation(source, source, "en") == []
        issues = check_translation(source, translation, "en")
        assert {issue.code for issue in issues} == {"placeholder_missing", "placeholder_extra"}
        assert {issue.detail["token"] for issue in issues} == {source, translation}

    assert (
        check_translation(
            "{{name}} {price, number, ::currency/USD precision-integer}",
            "{{ name }} {price, number, ::precision-integer currency/USD}",
            "en",
        )
        == []
    )


def test_prose_percent_signs_are_not_printf():
    samples = [
        ("50% discount", "en"),
        ("100% off", "en"),
        ("50% of users", "en"),
        ("20% left", "en"),
        ("50 % de", "fr"),
        ("50 % de réduction", "fr"),
        ("50% de descuento", "es"),
        ("Sconto del 50%", "it"),
        ("50% de desconto", "pt-BR"),
        ("Giảm 50% giá", "vi"),
        ("50% giá", "vi"),
    ]
    for text, locale in samples:
        assert check_translation(text, text, locale) == [], (text, locale)
    missing = check_translation("50% off, %d left", "50% off", "en")
    assert [(issue.code, issue.detail["token"]) for issue in missing] == [
        ("placeholder_missing", "%d")
    ]
    assert check_translation("%-10s", "%s", "en") == []


def test_romance_plurals_do_not_require_compact_many():
    source = "{count, plural, one {# item} other {# items}}"
    for locale in ("fr", "es", "it", "pt-BR"):
        assert check_translation(source, source, locale) == [], locale
        missing_one = [
            issue.detail["category"]
            for issue in check_translation("{count, plural, other {#}}", "{count, plural, other {#}}", locale)
            if issue.code == "icu_plural"
        ]
        assert missing_one == ["one"], locale
    # Slavic many is a real category and stays an error.
    russian = {
        issue.detail["category"]
        for issue in check_translation(source, "{count, plural, other {#}}", "ru")
        if issue.code == "icu_plural"
    }
    assert "many" in russian
    assert "one" in russian


def test_apostrophe_quoting_is_only_applied_to_icu():
    assert check_translation("L'{{ app }}", "L'{{app}}", "fr") == []
    assert _codes("L'{{ app }}", "Bonjour", "fr") == ["placeholder_missing"]
    assert check_translation("C'est l'heure", "It's time", "fr") == []
    assert check_translation("aujourd'hui", "today", "fr") == []
    assert check_translation("L'{0:C2}", "{0:C2}", "fr") == []
    assert check_translation("L'{user.name}", "Bonjour {user.name}", "fr") == []
    # A real ICU argument is still quoted by a preceding apostrophe.
    assert _codes("{app}", "L'{app}", "fr") == ["placeholder_missing"]
    assert check_translation("{app}", "L''{app}", "fr") == []


def test_non_icu_single_braces_are_placeholders_not_syntax_errors():
    assert check_translation("{0:C2}", "{0:C2}", "en") == []
    assert check_translation("{user.name}", "{user.name}", "en") == []
    assert check_translation("{ '@' }", "{'@'}", "en") == []
    assert check_translation("{", "{", "en") == []
    assert check_translation('{"a": 1}', '{"a": 1}', "en") == []
    assert check_translation("{0,10}", "{0,10}", "en") == []
    assert check_translation("function() { return 1; }", "function() { return 1; }", "en") == []
    dropped = check_translation("Price {0:C2}", "Prix", "fr")
    assert [issue.code for issue in dropped] == ["placeholder_missing"]
    assert dropped[0].detail["token"] == "{0:C2}"
    assert "icu_syntax" not in _codes("{user.name}", "nom", "en")


def test_ios_i18next_vue_and_rails_tokens():
    assert check_translation("Hello %@", "Bonjour %@", "fr") == []
    assert _codes("Hello %@", "Bonjour", "fr") == ["placeholder_missing"]
    changed_width = check_translation("Count %lld", "Compte %d", "fr")
    assert {issue.detail["token"] for issue in changed_width} == {"%lld", "%d"}
    assert check_translation("Use $t(key)", "Utiliser $t(key)", "fr") == []
    assert check_translation("$t('common.hello')", "$t(common.hello)", "en") == []
    assert _codes("Hello $t(key)", "Hello", "en") == ["placeholder_missing"]
    assert check_translation("See @:key", "Voir @:key", "fr") == []
    assert _codes("See @:message.hello", "Voir", "fr") == ["placeholder_missing"]
    rails = check_translation("Hi %{name}", "Salut {name}", "fr")
    assert {issue.detail["token"] for issue in rails} == {"%{name}", "{name}"}
    assert check_translation("Hi %{ name }", "Salut %{name}", "fr") == []


def test_html_attribute_errors_use_the_translation_offset():
    translation = '<a href="{url">Save {name}</a>'
    issues = check_translation('<a href="{url}">Save {name}</a>', translation, "en")
    syntax = next(issue for issue in issues if issue.code == "icu_syntax")
    assert translation in syntax.message
    assert syntax.start == translation.index("{url") + len("{url")
    assert syntax.detail["error"].split(": ", 1)[-1] == translation
    prefixed = 'Go <a href="{url">now</a>'
    prefixed_issues = check_translation('<a href="{url}">now</a>', prefixed, "en")
    prefixed_syntax = next(issue for issue in prefixed_issues if issue.code == "icu_syntax")
    assert prefixed_syntax.start == prefixed.index("{url") + len("{url")
    image = '<img alt="{name">'
    image_issues = check_translation('<img alt="{name}">', image, "en")
    image_syntax = next(issue for issue in image_issues if issue.code == "icu_syntax")
    assert image in image_syntax.message
    assert image_syntax.start == image.index("{name") + len("{name")


def test_html_inside_plural_keeps_categories():
    source = '{count, plural, one {<b class="item"># item</b>} other {# items}}'
    assert check_translation(source, source, "en") == []
    missing = check_translation(
        source,
        '{count, plural, one {<b class="item"># item</b>}}',
        "en",
    )
    assert [issue.code for issue in missing] == ["icu_other"]
    anchor = '{count, plural, one {<a href="x"># item</a>} other {<a href="x"># items</a>}}'
    assert check_translation(anchor, anchor, "en") == []
    dropped = check_translation(
        anchor,
        '{count, plural, one {<a href="x"># item</a>}}',
        "en",
    )
    assert [issue.code for issue in dropped] == ["icu_other", "html_mismatch"]


def test_parse_failure_does_not_invent_placeholders():
    tail = check_translation("Hi {name}", "Chào {name} {", "vi")
    assert [issue.code for issue in tail] == ["icu_syntax"]
    assert "Chào {name} {" in tail[0].message
    assert "·" not in tail[0].message
    plural = check_translation(
        "{count, plural, one {# item} other {# items}}",
        "{count, plural, one {# mục}",
        "vi",
    )
    assert [issue.code for issue in plural] == ["icu_syntax"]
    assert "{count, plural, one {# mục}" in plural[0].message
    assert "·" not in plural[0].message
    assert all(issue.detail.get("token") != "{#mục}" for issue in plural)


def test_messages_quote_original_text_not_the_mask():
    issues = check_translation("{{{ name }}}", "{{ name }}", "en")
    assert {issue.detail["token"] for issue in issues} == {"{{{name}}}", "{{name}}"}
    assert all("·" not in issue.message for issue in issues)
    assert all("·" not in str(issue.detail) for issue in issues)


def test_unclosed_brace_before_a_non_ascii_word_is_syntax():
    issues = check_translation("Nhấn { để bắt đầu", "Nhấn { để bắt đầu", "vi")
    assert [issue.code for issue in issues] == ["icu_syntax", "icu_syntax"]
    assert "Nhấn { để bắt đầu" in issues[0].message
    assert check_translation("{", "{", "en") == []


def test_percent_before_a_word_is_not_printf():
    assert check_translation("50%off", "50%off", "en") == []
    assert check_translation("50% off", "50%off", "en") == []
    assert _codes("Save %d", "Save") == ["placeholder_missing"]
    assert set(_codes("Count %lld", "Compte %d", "fr")) == {
        "placeholder_missing",
        "placeholder_extra",
    }


def test_deeply_unclosed_braces_are_rejected_quickly():
    import time

    samples = ["%{" * 16000, "{ " * 16000, "{{x" * 10000, "{a" * 8000]
    for sample in samples:
        started = time.perf_counter()
        issues = check_translation(sample, "ok", "en")
        elapsed = time.perf_counter() - started
        assert elapsed < 1, (sample[:12], elapsed)
        assert [issue.code for issue in issues] == ["qa_limit"]


def test_printf_zero_run_is_checked_quickly():
    import time

    # "0" fits both the flag and the width, which used to backtrack quadratically.
    sample = "%" + "0" * (TEXT_MAX_LENGTH - 1)
    started = time.perf_counter()
    check_translation("hi", sample, "en")
    elapsed = time.perf_counter() - started
    assert elapsed < 1, elapsed
    assert check_translation("%05d %0*d %08.3f", "%05d %0*d %08.3f", "en") == []


def test_unclosed_typed_argument_with_long_spaces_is_checked_quickly():
    import time

    # Spaces after the style comma used to fit three overlapping \s* runs: cubic backtracking.
    sample = "{a, number, " + " " * (TEXT_MAX_LENGTH - 12)
    started = time.perf_counter()
    check_translation("Hello {a}", sample, "en")
    elapsed = time.perf_counter() - started
    assert elapsed < 1, elapsed
    assert check_translation("{a, number, ::currency/EUR }", "{a, number, ::currency/EUR}", "en") == []
    assert check_translation("{ a , number }", "{a, number}", "en") == []


def test_repeated_unclosed_calls_and_arguments_are_checked_quickly():
    import collections
    import time

    from app.services.translation_qa import _add_plain_arguments

    # Each unclosed start used to rescan the rest of the text: quadratic.
    calls = "$t(-," * (TEXT_MAX_LENGTH // 5)
    started = time.perf_counter()
    check_translation(calls, "x", "en")
    _add_plain_arguments("{0,date,|" * (TEXT_MAX_LENGTH // 9), collections.Counter())
    elapsed = time.perf_counter() - started
    assert elapsed < 0.2, elapsed
    assert check_translation("$t(app.name, {\"count\": 1})", "$t(app.name, {\"count\": 1})", "en") == []


def test_qa_refuses_oversized_or_deeply_nested_input():
    oversized = check_translation("x" * (TEXT_MAX_LENGTH + 1), "y", "en")
    assert [issue.code for issue in oversized] == ["qa_limit"]
    assert oversized[0].severity == "warning"
    deep = check_translation("{" * (MAX_NESTING + 1), "ok", "en")
    assert [issue.code for issue in deep] == ["qa_limit"]
    assert deep[0].detail["limit"] == MAX_NESTING


def test_deeply_nested_tags_do_not_crash_the_worker():
    import subprocess
    import sys
    from pathlib import Path

    # The native ICU parser recursed once per open tag and segfaulted the process,
    # so run it in a child: a regression fails this test instead of the whole suite.
    # HTMLParser reads <script>/<style>/comment bodies and attribute values as
    # text, but the ICU parser still opens tags there.
    code = (
        "from app.services.translation_qa import check_translation\n"
        "deep = '<b>' * 5000\n"
        "for text in (deep, '<x-y >' * 5000, '<script>' + deep, '<style>' + deep,\n"
        "             '<!--' + deep, '<a title=\"' + deep + '\">x</a>'):\n"
        "    issues = check_translation('Hi <b>there</b>', text, 'de')\n"
        "    assert 'qa_limit' in [issue.code for issue in issues], text[:20]\n"
    )
    result = subprocess.run(
        [sys.executable, "-c", code],
        cwd=Path(__file__).resolve().parents[1],
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stderr[-2000:]
    # Just past the limit is skipped too; shallow markup is still checked.
    deep = check_translation("Hi", "<b>" * (MAX_NESTING + 1), "en")
    assert "qa_limit" in [issue.code for issue in deep]
    assert "qa_limit" not in _codes("<b>x</b>", "<b>y</b>")


def test_decoded_html_attributes_do_not_crash_the_worker():
    import subprocess
    import sys
    from pathlib import Path

    # HTMLParser decodes attributes after the raw-text nesting checks.
    code = (
        "from app.limits import TEXT_MAX_LENGTH\n"
        "from app.services.translation_qa import MAX_NESTING, check_translation\n"
        "for encoded, count in (('&lt;b>', 5000), ('&#60;b>', 4500),\n"
        "                       ('&#123;n, select, other &#123;', 1000),\n"
        "                       ('&lt;b>', MAX_NESTING + 1)):\n"
        "    text = '<a title=\"' + encoded * count + '\">x</a>'\n"
        "    assert len(text) <= TEXT_MAX_LENGTH\n"
        "    for source, translation in (('Hello', text), (text, 'Hello')):\n"
        "        issues = check_translation(source, translation, 'en')\n"
        "        assert 'qa_limit' in [issue.code for issue in issues], encoded\n"
    )
    result = subprocess.run(
        [sys.executable, "-c", code],
        cwd=Path(__file__).resolve().parents[1],
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stderr[-2000:]
    shallow = '<a title="&lt;b>{name}&lt;/b>">Hello</a>'
    assert "qa_limit" not in _codes(shallow, shallow)
    assert "placeholder_missing" in _codes(shallow, shallow.replace("{name}", ""))


def test_select_with_many_duplicate_fallback_branches_is_checked_quickly():
    import time

    sel_src = "{g, select, " + " ".join(f"k{i} {{x}}" for i in range(3000)) + " other {x}}"
    big_other = "{g, select, other {" + "hello {name} " * 2000 + "}}"
    assert len(sel_src) <= TEXT_MAX_LENGTH and len(big_other) <= TEXT_MAX_LENGTH
    started = time.perf_counter()
    issues = check_translation(sel_src, big_other, "en")
    elapsed = time.perf_counter() - started
    assert elapsed < 1, elapsed
    assert [issue.code for issue in issues] == ["placeholder_extra"]


def test_distinct_branch_char_budget_emits_single_qa_limit():
    import time

    big_src = "{g, select, other {" + "hello " * 4000 + "}}"
    sel_dst = "{g, select, " + " ".join(f"k{i} {{v{i}}}" for i in range(1800)) + " other {ok}}"
    assert len(big_src) <= TEXT_MAX_LENGTH and len(sel_dst) <= TEXT_MAX_LENGTH
    started = time.perf_counter()
    issues = check_translation(big_src, sel_dst, "en")
    elapsed = time.perf_counter() - started
    assert elapsed < 1, elapsed
    assert [issue.code for issue in issues] == ["qa_limit"]
    assert issues[0].severity == "warning"
    assert issues[0].detail == {"max_chars": MAX_WORK_CHARS, "max_checks": MAX_BRANCH_CHECKS}


def test_distinct_branch_call_budget_emits_single_qa_limit():
    import time

    # Exactly MAX_BRANCH_CHECKS branches (MAX_BRANCH_CHECKS - 1 keys + other) stays within budget.
    exact_count = MAX_BRANCH_CHECKS - 1
    exact_src = "{g, select, " + " ".join(f"k{i} {{v{i}}}" for i in range(exact_count)) + " other {ok}}"
    exact_dst = "{g, select, " + " ".join(f"k{i} {{w{i}}}" for i in range(exact_count)) + " other {ok}}"
    assert check_translation(exact_src, exact_dst, "en") == []

    # MAX_BRANCH_CHECKS + 1 branches exceeds the budget.
    over_src = "{g, select, " + " ".join(f"k{i} {{v{i}}}" for i in range(MAX_BRANCH_CHECKS)) + " other {ok}}"
    over_dst = "{g, select, " + " ".join(f"k{i} {{w{i}}}" for i in range(MAX_BRANCH_CHECKS)) + " other {ok}}"
    assert len(over_src) <= TEXT_MAX_LENGTH and len(over_dst) <= TEXT_MAX_LENGTH
    started = time.perf_counter()
    issues = check_translation(over_src, over_dst, "en")
    elapsed = time.perf_counter() - started
    assert elapsed < 1, elapsed
    assert [issue.code for issue in issues] == ["qa_limit"]
    assert issues[0].severity == "warning"
    assert issues[0].detail == {"max_chars": MAX_WORK_CHARS, "max_checks": MAX_BRANCH_CHECKS}


def test_many_distinct_placeholders_inside_select_branch_is_checked_quickly():
    import time

    src = "{g, select, other {" + "".join(f"{{a{i}}}" for i in range(4500)) + "}}"
    dst = "{g, select, other {" + "".join(f"{{b{i}}}" for i in range(4500)) + "}}"
    assert len(src) <= TEXT_MAX_LENGTH and len(dst) <= TEXT_MAX_LENGTH
    started = time.perf_counter()
    issues = check_translation(src, dst, "en")
    elapsed = time.perf_counter() - started
    assert elapsed < 1, elapsed
    assert len(issues) == MAX_ISSUES


def test_nested_malformed_select_does_not_backtrack_exponentially():
    import time

    sample = "x" * 28000
    for _ in range(10):
        sample = "{a, select, k {" + sample + "} !}"
    assert len(sample) <= TEXT_MAX_LENGTH
    started = time.perf_counter()
    check_translation(sample, sample, "en")
    elapsed = time.perf_counter() - started
    assert elapsed < 1, elapsed

    # Failed outer blocks must not re-count inner placeholders exponentially.
    nested = "{{name}}"
    for _ in range(4):
        nested = "{a, select, k {" + nested + "} !}"
    issues = check_translation("{{name}}", nested, "en")
    extra = next(issue for issue in issues if issue.code == "placeholder_extra")
    assert extra.detail["translation_count"] == 1

    # Spaced ngx placeholder inside a malformed select hits the `{{` guard in _shield_span.
    spaced = " {{name}} "
    for _ in range(4):
        spaced = "{a, select, k {" + spaced + "} !}"
    spaced_issues = check_translation("{{name}}", spaced, "en")
    assert all(
        issue.code not in {"placeholder_missing", "placeholder_extra"} for issue in spaced_issues
    )


def _return(text: str):
    def fake_batch(source_locale, items, on_progress=None):
        return {item.id: {locale: text for locale in item.locales} for item in items}

    return fake_batch


def test_batch_proposals_include_qa(client, monkeypatch):
    project = make_project(client, "QA batch", targets=["en"])
    pid = project["id"]
    created = client.post(
        f"/api/projects/{pid}/strings",
        json={"key": "hi", "source_text": "Hello {name}"},
    ).json()
    monkeypatch.setattr("app.services.translate.translate_batch", _return("Hello"))
    body = client.post(f"/api/projects/{pid}/translate/proposals", json={"locales": ["en"]}).json()
    assert body["job_id"] is None
    item = body["items"][0]
    assert item["string_id"] == created["id"]
    assert item["translations"]["en"] == "Hello"
    assert item["issues"]["en"][0]["code"] == "placeholder_missing"
    stored = client.get(f"/api/projects/{pid}/strings").json()["items"][0]
    assert all(row["value"] == "" for row in stored["translations"])


def test_retranslate_proposals_include_qa(client, monkeypatch):
    project = make_project(client, "QA retranslate", targets=["en"])
    pid = project["id"]
    created = client.post(
        f"/api/projects/{pid}/strings",
        json={"key": "hi", "source_text": "Hello {name}", "translations": {"en": "Hello"}},
    ).json()
    monkeypatch.setattr("app.services.translate.translate_batch", _return("Hi"))
    body = client.post(
        f"/api/projects/{pid}/translate/proposals",
        json={"scope": "strings", "string_ids": [created["id"]], "locales": ["en"], "overwrite": True},
    ).json()
    assert body["items"][0]["translations"]["en"] == "Hi"
    assert body["items"][0]["issues"]["en"][0]["code"] == "placeholder_missing"
    stored = client.get(f"/api/projects/{pid}/strings/{created['id']}").json()
    assert next(row["value"] for row in stored["translations"] if row["locale"] == "en") == "Hello"


def test_single_string_preview_includes_qa(client, monkeypatch):
    project = make_project(client, "QA preview", targets=["en"])
    pid = project["id"]
    monkeypatch.setattr("app.services.translate.translate_batch", _return("Hello"))
    before = client.get(f"/api/projects/{pid}/activities").json()["total"]
    body = client.post(
        f"/api/projects/{pid}/translate/preview",
        json={"source_text": "Hello {name}", "locales": ["en"]},
    ).json()
    assert body["translations"]["en"] == "Hello"
    issue = body["issues"]["en"][0]
    assert issue["code"] == "placeholder_missing"
    assert set(issue) == {"code", "severity", "message", "start", "end", "detail"}
    assert client.get(f"/api/projects/{pid}/activities").json()["total"] == before


def test_proposal_job_includes_qa(client, session_factory, monkeypatch):
    project = make_project(client, "QA job", targets=["en"])
    pid = project["id"]
    created = client.post(
        f"/api/projects/{pid}/strings",
        json={"key": "hi", "source_text": "Hello {name}"},
    ).json()
    monkeypatch.setattr("app.services.translate.SessionLocal", session_factory)
    monkeypatch.setattr("app.services.translate.translate_batch", _return("Hello"))
    monkeypatch.setattr("app.routers.translate.SYNC_THRESHOLD", 0)
    response = client.post(
        f"/api/projects/{pid}/translate/proposals",
        json={"scope": "strings", "string_ids": [created["id"]], "locales": ["en"]},
    )
    assert response.status_code == 200, response.text
    job = client.get(f"/api/jobs/{response.json()['job_id']}").json()
    assert job["status"] == "completed", job
    assert job["result"]["items"][0]["issues"]["en"][0]["code"] == "placeholder_missing"


def test_qa_does_not_block_save_apply_or_publish(client, monkeypatch):
    project = make_project(client, "QA advisory", targets=["en"])
    pid = project["id"]
    created = client.post(
        f"/api/projects/{pid}/strings",
        json={"key": "hi", "source_text": "Hello {name}"},
    ).json()
    monkeypatch.setattr("app.services.translate.translate_batch", _return("Hello"))

    proposals = client.post(
        f"/api/projects/{pid}/translate/proposals",
        json={"scope": "strings", "string_ids": [created["id"]], "locales": ["en"]},
    ).json()
    assert proposals["items"][0]["issues"]["en"][0]["severity"] == "error"
    applied = client.post(
        f"/api/projects/{pid}/translate/apply",
        json={
            "items": [
                {
                    "string_id": created["id"],
                    "expected_source_text": "Hello {name}",
                    "translations": {"en": "Hello"},
                }
            ]
        },
    )
    assert applied.status_code == 200, applied.text
    assert applied.json()["translated_count"] == 1

    saved = client.patch(
        f"/api/projects/{pid}/strings/{created['id']}",
        json={"translations": {"en": "Hi"}},
    )
    assert saved.status_code == 200, saved.text
    direct = client.post(
        f"/api/projects/{pid}/translate",
        json={"scope": "strings", "string_ids": [created["id"]], "locales": ["en"], "overwrite": True},
    )
    assert direct.status_code == 200, direct.text
    assert direct.json()["translated_count"] == 1
    published = publish_strings(client, pid, [created["id"]])
    assert published["affected"] == 1
    stored = client.get(f"/api/projects/{pid}/strings/{created['id']}").json()
    assert stored["status"] == "public"
    assert next(row["value"] for row in stored["translations"] if row["locale"] == "en") == "Hello"


def test_qa_endpoint_is_read_only_and_checks_access(client, monkeypatch):
    project = make_project(client, "QA endpoint", targets=["en"])
    other = make_project(client, "QA other", targets=["en"])
    pid = project["id"]
    created = client.post(
        f"/api/projects/{pid}/strings",
        json={"key": "hi", "source_text": "Hello {name}"},
    ).json()
    path = f"/api/projects/{pid}/translate/qa"
    body = {"source_text": "Hello {name}", "translation": "Hello", "locale": "en"}
    before = client.get(f"/api/projects/{pid}/activities").json()["total"]

    checked = client.post(path, json=body)
    assert checked.status_code == 200, checked.text
    issue = checked.json()["issues"][0]
    assert issue["code"] == "placeholder_missing"
    assert issue["severity"] == "error"
    assert set(issue) == {"code", "severity", "message", "start", "end", "detail"}
    clean = client.post(path, json={**body, "translation": "Bonjour {name}"})
    assert clean.status_code == 200, clean.text
    assert clean.json()["issues"] == []
    assert client.get(f"/api/projects/{pid}/activities").json()["total"] == before
    stored = client.get(f"/api/projects/{pid}/strings/{created['id']}").json()
    assert all(row["value"] == "" for row in stored["translations"])

    assert client.post(path, json={**body, "locale": "vi"}).status_code == 400
    assert client.post(path, json={**body, "locale": "fr"}).status_code == 400

    key = client.post(f"/api/projects/{pid}/api-keys", json={"name": "qa"})
    assert key.status_code == 201, key.text
    headers = {"X-API-Key": key.json()["key"]}
    client.cookies.clear()
    monkeypatch.setattr(settings, "auth_dev_bypass", False)
    assert client.post(path, json=body).status_code == 401
    assert client.post(path, json=body, headers=headers).status_code == 200
    assert client.post(f"/api/projects/{other['id']}/translate/qa", json=body, headers=headers).status_code == 404
    assert client.post("/api/projects/not-found/translate/qa", json=body, headers=headers).status_code == 404


def test_catalog_and_missing_list_do_not_run_qa(client, monkeypatch):
    project = make_project(client, "QA catalog", targets=["en", "ja"])
    pid = project["id"]
    client.post(
        f"/api/projects/{pid}/strings",
        json={"key": "hi", "source_text": "Hello {name}", "translations": {"en": "Hello"}},
    )

    def fail_batch(*args, **kwargs):
        raise AssertionError("listing missing strings must not translate or run QA")

    monkeypatch.setattr("app.services.translate.translate_batch", fail_batch)
    listed = client.get(f"/api/projects/{pid}/strings").json()["items"][0]
    assert "issues" not in listed
    assert all("issues" not in row for row in listed["translations"])
    missing = client.post(f"/api/projects/{pid}/translate/missing", json={"locales": ["en", "ja"]}).json()
    assert missing["items"]
    assert all(item["issues"] == {} for item in missing["items"])
    assert missing["items"][0]["translations"]["ja"] == ""
