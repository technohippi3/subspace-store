"""Only installer-owned native services and per-start secret retrieval."""
import grp
import json
import os
from pathlib import Path
import pwd
import shlex
import stat
from common import ID, command, json_file, paths, public_directory, require, sync_directory

UNIT_DIRECTORY = Path("/usr/lib/systemd/system")


def render(config, release, secrets):
    """Render installer-owned units through the release-pinned TypeScript renderer."""
    result = command([str(release / "bin/node"), str(release / "native/units.ts"), "render",
                      "--config", str(config["_file"]), "--secrets-config", str(config["secretsConfig"]), "--secrets-stdin", "--release", str(release)],
                     input=json.dumps(secrets, separators=(",", ":")).encode())
    return json.loads(result)


def shared_lock(path):
    fd = os.open(path, os.O_CREAT | os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, 0o644)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == 0
                and not info.st_mode & 0o022, "unsafe-lifecycle-lock")
        os.fchmod(fd, 0o644)
        os.fsync(fd)
    finally:
        os.close(fd)


def prepare(config, release):
    require(os.geteuid() == 0, "root-required")
    for service in config["services"].values():
        try:
            pwd.getpwnam(service["user"])
        except KeyError:
            command(["/usr/sbin/useradd", "--system", "--user-group", "--no-create-home", "--shell", "/usr/sbin/nologin", service["user"]])
        require(pwd.getpwnam(service["user"]).pw_uid != 0)
    try:
        pwd.getpwnam("subspace-secrets")
    except KeyError:
        command(["/usr/sbin/useradd", "--system", "--user-group", "--no-create-home", "--shell", "/usr/sbin/nologin", "subspace-secrets"])
    base = Path(config["baseDirectory"])
    public_directory(base, parents=True, exist_ok=True)
    state = paths(config)
    public_directory(state["lock"].parent, exist_ok=True)
    for name in ('lock','subsLock'):
        shared_lock(state[name])
    for name in ("receipt", "latch"):
        require(not state[name].is_symlink(), "unsafe-lifecycle-state")
    state["checkpoints"].mkdir(exist_ok=True, mode=0o700)
    runtime, runner = json_file(config["storeConfig"]), json_file(config["runnerConfig"])
    for role, directory in (("store", Path(runtime["database"]).parent), ("store", Path(runner["controller"]["dir"])),
                            ("store", Path(runner["controller"]["snapshot_dir"])), ("subs", Path(runner["subs"]["data_dir"]))):
        user = pwd.getpwnam(config["services"][role]["user"])
        if not directory.exists():
            directory.mkdir(parents=True, mode=0o700)
            os.chown(directory, user.pw_uid, user.pw_gid)
        require(directory.is_dir() and not directory.is_symlink() and directory.stat().st_uid == user.pw_uid,
                "persistent-data-owner-mismatch")
    public_directory(config["releaseDirectory"], parents=True, exist_ok=True)
    public_directory(Path(config["currentPath"]).parent, parents=True, exist_ok=True)
    secrets = json_file(config["secretsConfig"])
    secret_root = Path(secrets["outputRoot"])
    require(secret_root.is_absolute() and secret_root.parts[:2] == ('/', 'run') and
            len(secret_root.parts) > 2 and all(ID.fullmatch(part) for part in secret_root.parts[2:]),
            "runtime-storage-required")
    secret_root.mkdir(parents=True, exist_ok=True, mode=0o700)
    secret_identity = pwd.getpwnam("subspace-secrets")
    os.chown(secret_root, secret_identity.pw_uid, secret_identity.pw_gid)
    rendered = render(config, release, secrets)
    for name, text in rendered.items():
        (UNIT_DIRECTORY / name).write_text(text)
    sync_directory(UNIT_DIRECTORY)
    command(["/usr/bin/systemctl", "daemon-reload"])
    return list(rendered)


def unit(config, role):
    return "subspace-" + config["installation"] + "-" + role + ".service"


def control(config, operation, roles=("proxy", "store", "subs")):
    command(["/usr/bin/systemctl", operation, *[unit(config, role) for role in roles]], timeout=40)


def stopped(config):
    for role in ("store", "subs", "proxy"):
        result = command(["/usr/bin/systemctl", "show", unit(config, role), "--property=MainPID", "--value"])
        require(result.strip() == b"0", "writer-still-active")
