"""Coordinate commands that change locale files or the push index."""

import errno
import os
from collections.abc import Iterator
from contextlib import contextmanager

from x_locale_cli.config import CONFIG_DIR
from x_locale_cli.errors import XLocaleError

if os.name == "nt":
    import msvcrt
else:
    import fcntl


@contextmanager
def workspace_write_lock() -> Iterator[None]:
    """Take a process lock for the workspace and release it when the command exits."""
    path = CONFIG_DIR / "workspace.lock"
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        lock = path.open("a+b")
    except OSError as exc:
        raise XLocaleError(f"Could not open workspace lock {path}: {exc}") from exc

    # Keep the lock file in place so all processes lock the same file.
    with lock:
        try:
            if os.name == "nt":
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno in {errno.EACCES, errno.EAGAIN}:
                raise XLocaleError(
                    "Another loc command is updating this workspace. Retry after it finishes."
                ) from exc
            raise XLocaleError(f"Could not acquire workspace lock {path}: {exc}") from exc

        try:
            yield
        finally:
            if os.name == "nt":
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
