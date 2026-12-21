"""Open service files and change DATA_DIR permissions without following symlinks."""

import os
from pathlib import Path
import shutil
import stat
import sys
from contextlib import contextmanager


@contextmanager
def directory(path):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open("/", flags)
    try:
        for part in Path(os.path.abspath(path)).parts[1:]:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def read_env(path, optional):
    try:
        with directory(os.path.dirname(path)) as parent:
            fd = os.open(os.path.basename(path), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
            with os.fdopen(fd, "rb") as stream:
                if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                    raise ValueError("EnvironmentFile must be a regular file")
                shutil.copyfileobj(stream, sys.stdout.buffer)
    except FileNotFoundError:
        if not optional:
            raise


def entry_type(info, restoring):
    if stat.S_ISDIR(info.st_mode):
        return "d"
    if stat.S_ISREG(info.st_mode):
        if info.st_nlink != 1:
            if restoring:
                return None
            raise ValueError("DATA_DIR contains a hard-linked file")
        return "f"
    return None


def change_permissions(fd, path, kind, info, restoring, owner, originals, env_path):
    mode = None
    uid, gid = owner
    if restoring:
        saved = originals.get(path)
        if saved and saved[3] == kind:
            uid, gid, mode = int(saved[0]), int(saved[1]), int(saved[2], 8)
    elif kind == "d":
        mode = 0o700
    else:
        if info.st_mode & 0o6000:
            raise ValueError("DATA_DIR contains a set-ID file")
        # Downloaded runtime helpers (for example cloudflared) still need to
        # run after the service account takes ownership.
        mode = 0o700 if info.st_mode & stat.S_IXUSR else 0o600
        if path == env_path:
            uid = gid = 0
            mode = 0o600

    # O_PATH pins even an unreadable file without opening a device or FIFO.
    pinned = f"/proc/self/fd/{fd}"
    os.chown(pinned, uid, gid)
    if mode is not None:
        os.chmod(pinned, mode)


def entries(data, root):
    for relative, dirs, files, parent in os.fwalk(".", dir_fd=root, follow_symlinks=False):
        path = os.path.normpath(os.path.join(data, relative))
        yield path, parent
        files.extend(name for name in dirs if stat.S_ISLNK(os.lstat(name, dir_fd=parent).st_mode))
        for name in files:
            fd = os.open(name, os.O_PATH | os.O_NOFOLLOW, dir_fd=parent)
            try:
                yield os.path.join(path, name), fd
            finally:
                os.close(fd)


if __name__ == "__main__":
    action, data, *args = sys.argv[1:]
    if action == "read-env":
        read_env(data, args[0] == "optional")
    else:
        restoring = action == "restore"
        originals = {}
        if restoring:
            owner = (0, 0)
            if args[0]:
                for record in Path(args[0]).read_bytes().split(b"\0"):
                    if record:
                        saved, name = os.fsdecode(record).split(" ", 1)
                        originals[name] = saved.split(":")
        elif action == "apply":
            owner = tuple(map(int, args))
        env_path = os.path.join(data, ".env")
        skipped = False
        failed = False
        with directory(data) as root:
            for path, fd in entries(data, root):
                info = os.fstat(fd)
                kind = entry_type(info, restoring)
                if kind is None:
                    if restoring:
                        print(f"Skipped unsafe DATA_DIR entry: {os.path.relpath(path, data)!r}", file=sys.stderr)
                        skipped = True
                    continue  # Neither follow symlinks nor change special files.
                if action in ("check", "snapshot"):
                    if kind == "f" and info.st_mode & 0o6000:
                        raise ValueError("DATA_DIR contains a set-ID file")
                    if action == "snapshot":
                        record = f"{info.st_uid}:{info.st_gid}:{stat.S_IMODE(info.st_mode):o}:{kind} {path}\0"
                        sys.stdout.buffer.write(os.fsencode(record))
                else:
                    try:
                        change_permissions(fd, path, kind, info, restoring, owner, originals, env_path)
                    except OSError as error:
                        if not restoring:
                            raise
                        print(f"Cannot restore DATA_DIR entry {os.path.relpath(path, data)!r}: {error.strerror}",
                              file=sys.stderr)
                        failed = True
        if failed:
            sys.exit(1)
        if skipped:
            sys.exit(2)
