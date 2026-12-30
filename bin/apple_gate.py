"""One machine-wide slot for a Trantor Xcode or simulator run."""
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

LOCKS = Path("/tmp/trantor-sim-locks")
SHIMS = Path(__file__).resolve().parent / "heavy-gate-shim/apple"
UDID = re.compile(r"^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$")


def refuse(reason, root):
    owner = os.environ.get("RELAY_SESSION") or os.environ.get("TRANTOR_AGENT_IDENTITY") or "local"
    text = f"Apple build refused for {owner}: {reason}"
    print(text, file=sys.stderr, flush=True)
    fd = os.open(root / "refusals.jsonl", os.O_APPEND | os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "a") as log:
        log.write(json.dumps({"at": time.time(), "owner": owner, "reason": reason}) + "\n")
    if sys.platform == "darwin":
        script = 'on run argv\ndisplay notification (item 1 of argv) with title "Trantor"\nend run'
        try:
            subprocess.run(["/usr/bin/osascript", "-e", script, "--", text], timeout=3, check=False)
        except (OSError, subprocess.TimeoutExpired):
            pass
    raise SystemExit(75)


def hold(root=LOCKS):
    root.mkdir(exist_ok=True, mode=0o700)
    if root.is_symlink() or root.stat().st_uid != os.getuid():
        raise SystemExit("Unsafe simulator lock directory")
    fd = os.open(root / "xcodebuild.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    lock = os.fdopen(fd, "r+")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        lock.close()
        refuse("another build or simulator run owns the machine slot", root)
    load = os.getloadavg()[0]
    if load > 40:
        lock.close()
        refuse(f"one-minute load {load:.2f} exceeds 40", root)
    processes = subprocess.check_output(["/bin/ps", "-axo", "comm="], text=True, timeout=5)
    if any(Path(line.strip()).name in ("xcodebuild", "simctl") for line in processes.splitlines()):
        lock.close()
        refuse("an existing Xcode or simulator process is running", root)
    lock.truncate(0)
    lock.write(str(os.getpid()))
    lock.flush()
    return lock


def drill():
    lock = hold()
    os.environ["PATH"] = str(SHIMS) + os.pathsep + os.environ.get("PATH", "")
    os.environ["TRANTOR_APPLE_PARENT"] = str(os.getpid())
    return lock


def guarded(tool, args):
    if tool == "xcrun":
        for index, arg in enumerate(args):
            if arg in ("simctl", "xcodebuild"):
                return guarded(arg, args[index+1:])
        return False
    if tool == "simctl":
        return bool(args) and args[0] not in ("list", "help", "shutdown", "get_app_container", "io")
    return tool == "xcodebuild"


def record_created(udid, name):
    # #18948: who made a simulator. The disk janitor deletes only recorded agent-made devices
    # whose card is done or whose seat is gone; unregistered devices are reported, never deleted.
    home = os.environ.get("HOME")
    if not home or not UDID.match(udid or ""):
        return
    bus = Path(home) / ".agent-bus"
    try:
        bus.mkdir(mode=0o700, exist_ok=True)
        registry, lock = bus / "simulators.json", bus / "simulators.lock"
        with open(lock, "a", encoding="utf-8") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            try:
                data = json.loads(registry.read_text())
            except (OSError, ValueError):
                data = {}
            row = data.get(udid) if isinstance(data.get(udid), dict) else {}
            data[udid] = {
                **row,
                "udid": udid,
                "name": name or row.get("name") or "",
                "project": os.environ.get("RELAY_PROJECT") or row.get("project") or "",
                "seat": os.environ.get("RELAY_SESSION") or os.environ.get("TRANTOR_AGENT_IDENTITY") or row.get("seat") or "",
                "card": os.environ.get("TRANTOR_CARD") or os.environ.get("RELAY_CARD") or row.get("card"),
                "createdAt": row.get("createdAt") or int(time.time() * 1000),
                "createdByAgent": True,
                "usedByAgent": True,
                "lastUsedAt": int(time.time() * 1000),
            }
            tmp = registry.with_name(registry.name + ".gate-tmp")
            tmp.write_text(json.dumps(data, indent=2) + "\n")
            os.chmod(tmp, 0o600)
            os.replace(tmp, registry)
    except OSError:
        pass


# simctl create [options] <name> <device type> [<runtime>]: the name is the first bare
# word. Options such as `--set <set>` come before it, so args[1] is not reliably the name.
TAKES_VALUE = {"--set", "--pair", "--display"}
def create_name(args):
    i = 1
    while i < len(args):
        word = args[i]
        if word.startswith("--") and "=" in word:
            i += 1
            continue
        if word.startswith("-"):
            i += 2 if word in TAKES_VALUE else 1
            continue
        return word
    return ""


def main(tool, args):
    path = os.environ.get("PATH", "").split(os.pathsep)
    os.environ["PATH"] = os.pathsep.join(p for p in path if Path(p).resolve() != SHIMS)
    if tool == "simctl" and args[:1] == ["create"]:
        # Run the create ourselves so the new UDID can be recorded; output passes through.
        # A create inside a gated drill reuses the parent's slot exactly like guarded() does.
        parent = os.environ.pop("TRANTOR_APPLE_PARENT", "")
        if not (parent == str(os.getppid()) and (LOCKS / "xcodebuild.lock").read_text() == parent):
            lock = hold()
            os.set_inheritable(lock.fileno(), True)
        # Pipe stdout only: the UDID lands in result.stdout while stderr (progress,
        # errors) streams to the caller as it happens — capture_output hid everything
        # until the create finished.
        result = subprocess.run([tool, *args], text=True, stdout=subprocess.PIPE)
        sys.stdout.write(result.stdout)
        if result.returncode == 0:
            token = result.stdout.strip().split()[-1] if result.stdout.strip() else ""
            record_created(token, create_name(args))
        return result.returncode
    if guarded(tool, args):
        parent = os.environ.pop("TRANTOR_APPLE_PARENT", "")
        if parent == str(os.getppid()) and (LOCKS / "xcodebuild.lock").read_text() == parent:
            load = os.getloadavg()[0]
            if load > 40:
                refuse(f"one-minute load {load:.2f} exceeds 40", LOCKS)
        else:
            lock = hold()
            os.set_inheritable(lock.fileno(), True)
    os.execvp(tool, [tool, *args])


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1], sys.argv[2:]))
