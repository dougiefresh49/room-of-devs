"""Locked read-change-write of a JSON map file (#144).

Every writer of a shared map (session_voices.json) reads the whole file,
changes one key, and renames a new file into place. Two writers inside the
same few milliseconds would drop one change, so each takes an O_EXCL lock
file `<path>.lock` around the whole cycle. The TypeScript twin is
tts-server/src/json-file-lock.ts: same lock file, same timings, change both
together.

Import from a script under scripts/:
    sys.path.insert(0, os.path.join(<scripts dir>, "lib"))
    from json_map_lock import update_json_map
"""

import json
import os
import time

LOCK_WAIT_S = 2.0  # give up after this; hooks are on the user's path
LOCK_RETRY_S = 0.015
LOCK_STALE_S = 5.0  # writers hold the lock for milliseconds; older = crashed


class LockTimeout(Exception):
    pass


def _acquire(lock_path):
    deadline = time.monotonic() + LOCK_WAIT_S
    while True:
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
        except FileExistsError:
            try:
                if time.time() - os.stat(lock_path).st_mtime > LOCK_STALE_S:
                    os.unlink(lock_path)
                    continue
            except FileNotFoundError:
                continue  # released between our open and stat
            if time.monotonic() >= deadline:
                raise LockTimeout(f"{lock_path} held for over {LOCK_WAIT_S}s")
            time.sleep(LOCK_RETRY_S)
            continue
        with os.fdopen(fd, "w") as fh:
            fh.write(str(os.getpid()))
        return


def update_json_map(path, mutate, reset_corrupt=False):
    """Run mutate(data) under `<path>.lock`; write tmp+rename if it returns True.

    A missing file reads as {}. A corrupt or non-object file raises ValueError,
    or reads as {} with reset_corrupt=True. Raises LockTimeout when the lock
    stays held past LOCK_WAIT_S. Returns whether the file was written.
    """
    lock_path = f"{path}.lock"
    _acquire(lock_path)
    try:
        try:
            with open(path, encoding="utf-8") as fh:
                data = json.load(fh)
            if not isinstance(data, dict):
                raise ValueError(f"{path} is not a JSON object")
        except FileNotFoundError:
            data = {}
        except ValueError:
            if not reset_corrupt:
                raise
            data = {}
        if not mutate(data):
            return False
        tmp = f"{path}.tmp.{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2)
            fh.write("\n")
        os.replace(tmp, path)
        return True
    finally:
        try:
            os.unlink(lock_path)
        except FileNotFoundError:
            pass
