"""One machine-wide slot for a Trantor Xcode or simulator run."""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import time

LOCKS = Path("/tmp/trantor-sim-locks")
SHIMS = Path(__file__).resolve().parent / "heavy-gate-shim/apple"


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


def main(tool, args):
    path = os.environ.get("PATH", "").split(os.pathsep)
    os.environ["PATH"] = os.pathsep.join(p for p in path if Path(p).resolve() != SHIMS)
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
    main(sys.argv[1], sys.argv[2:])
