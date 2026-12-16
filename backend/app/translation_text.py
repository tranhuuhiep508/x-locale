"""Shared blank-translation rules for SQL, API services, and AI responses."""

from __future__ import annotations

# Match both Python str.isspace() and JS trim() regardless of database collation.
WHITESPACE = (
    " \t\n\r\v\f\x1c\x1d\x1e\x1f\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005"
    "\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def has_translation_value(value: str | None) -> bool:
    return bool(value and value.strip(WHITESPACE))
