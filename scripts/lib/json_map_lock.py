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
LOCK_STALE_S = 5.0  # a lock with no pid written after this long is orphaned


class LockTimeout(Exception):
    pass


def _lock_pid(lock_path):
    try:
        with open(lock_path, encoding="utf-8") as fh:
            return int(fh.read().strip() or 0)
    except (OSError, ValueError):
        return 0


def _holder_gone(lock_path):
    """The holder's pid no longer runs, or it never wrote one in LOCK_STALE_S.

    A paused but live holder keeps its lock: breaking it on age alone would
    let the holder rename its stale snapshot over a newer write.
    """
    mtime = os.lstat(lock_path).st_mtime
    pid = _lock_pid(lock_path)
    if pid > 0:
        try:
            os.kill(pid, 0)
            return False
        except ProcessLookupError:
            return True
        except PermissionError:
            return False
    return time.time() - mtime > LOCK_STALE_S


def _acquire(lock_path):
    deadline = time.monotonic() + LOCK_WAIT_S
    while True:
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
        except FileExistsError:
            try:
                if _holder_gone(lock_path):
                    os.unlink(lock_path)
                    continue
            except FileNotFoundError:
                pass  # released between our open and check; retry
            if time.monotonic() >= deadline:
                raise LockTimeout(f"{lock_path} held for over {LOCK_WAIT_S}s")
            time.sleep(LOCK_RETRY_S)
            continue
        try:
            os.write(fd, str(os.getpid()).encode())
        except BaseException:
            os.close(fd)
            os.unlink(lock_path)
            raise
        os.close(fd)
        return


def _release(lock_path):
    # Only our own lock: if it was broken and retaken, it is someone else's.
    if _lock_pid(lock_path) != os.getpid():
        return
    try:
        os.unlink(lock_path)
    except FileNotFoundError:
        pass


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
        _release(lock_path)
