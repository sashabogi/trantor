"""One machine-wide slot for a Trantor Xcode or simulator run."""
from contextlib import contextmanager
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


@contextmanager
def registry_guard(bus):
    lock = bus / "simulators.write-lock"
    deadline = time.monotonic() + 2.5
    token = f"{os.getpid()}-{time.time_ns()}"
    while True:
        try:
            lock.mkdir()
            (lock / "owner.json").write_text(json.dumps({"pid": os.getpid(), "at": int(time.time() * 1000), "token": token}))
            break
        except FileExistsError:
            try:
                try:
                    owner = json.loads((lock / "owner.json").read_text())
                except (OSError, ValueError):
                    owner = {}
                dead = False
                if isinstance(owner.get("pid"), int) and owner["pid"] > 0:
                    try:
                        os.kill(owner["pid"], 0)
                    except ProcessLookupError:
                        dead = True
                    except PermissionError:
                        pass
                age = time.time() - (owner.get("at", 0) / 1000 or lock.stat().st_mtime)
                if dead or age > 30:
                    stale = lock.with_name(lock.name + "." + token + ".stale")
                    lock.rename(stale)
                    import shutil
                    shutil.rmtree(stale)
                    continue
            except OSError:
                pass
            if time.monotonic() >= deadline:
                raise TimeoutError("simulator registry is busy")
            time.sleep(0.02)
    try:
        def still_owner():
            if json.loads((lock / "owner.json").read_text()).get("token") != token:
                raise OSError("simulator registry lease expired")
        yield still_owner
    finally:
        try:
            if json.loads((lock / "owner.json").read_text()).get("token") == token:
                (lock / "owner.json").unlink()
                lock.rmdir()
        except (OSError, ValueError):
            pass


def record_created(udid, name, device_type="", runtime=""):
    # #18948: who made a simulator. The disk janitor deletes only recorded agent-made devices
    # whose card is done or whose seat is gone; unregistered devices are reported, never deleted.
    home = os.environ.get("HOME")
    if not home or not UDID.match(udid or ""):
        return
    bus = Path(home) / ".agent-bus"
    try:
        bus.mkdir(mode=0o700, exist_ok=True)
        registry, lock = bus / "simulators.json", bus / "simulators.lock"
        with registry_guard(bus) as still_owner, open(lock, "a", encoding="utf-8") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            try:
                data = json.loads(registry.read_text())
            except (OSError, ValueError):
                data = {}
            row = data.get(udid) if isinstance(data.get(udid), dict) else {}
            project = os.environ.get("RELAY_PROJECT") or row.get("project") or ""
            seat = (os.environ.get("RELAY_SESSION") or os.environ.get("TRANTOR_AGENT_IDENTITY") or row.get("seat") or "").split(":")[0]
            raw_card = os.environ.get("TRANTOR_CARD") or os.environ.get("RELAY_CARD") or row.get("card")
            card = int(raw_card) if str(raw_card).isdigit() else None
            claims = [claim for claim in row.get("claims", []) if (claim.get("project"), claim.get("seat"), claim.get("card")) != (project, seat, card)]
            claims.append({"project": project, "seat": seat, "card": card, "usedAt": int(time.time() * 1000)})
            data[udid] = {
                **row,
                "udid": udid,
                "deviceType": device_type or row.get("deviceType", ""),
                "runtime": runtime or row.get("runtime", ""),
                "claims": claims,
                "releasedAt": None,
                "cardDone": False,
                "name": name or row.get("name") or "",
                "project": project,
                "seat": seat,
                "card": card,
                "createdAt": row.get("createdAt") or int(time.time() * 1000),
                "createdByAgent": True,
                "usedByAgent": True,
                "lastUsedAt": int(time.time() * 1000),
            }
            tmp = registry.with_name(registry.name + ".gate-tmp")
            tmp.write_text(json.dumps(data, indent=2) + "\n")
            os.chmod(tmp, 0o600)
            still_owner()
            os.replace(tmp, registry)
    except OSError as error:
        try:
            pending = bus / "simulators.pending"
            pending.mkdir(exist_ok=True)
            (pending / f"{udid}.json").write_text(json.dumps({"pid": os.getpid(), "at": int(time.time() * 1000)}))
        except OSError:
            pass
        print(f"Warning: simulator ownership pending: {error}; device retained for review", file=sys.stderr)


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


def create_spec(args):
    name = create_name(args)
    if not name:
        return ("", "", "")
    index = args.index(name)
    values = args[index:index + 3]
    return tuple((values + ["", "", ""])[:3])


def shared_device(device_type, runtime):
    project = os.environ.get("RELAY_PROJECT")
    if not project or not device_type or not runtime:
        return None
    try:
        data = json.loads((Path(os.environ["HOME"]) / ".agent-bus" / "simulators.json").read_text())
        devices = json.loads(subprocess.check_output(["xcrun", "simctl", "list", "devices", "--json"], text=True, timeout=5))
        available = {d["udid"] for rows in devices.get("devices", {}).values() for d in rows if d.get("isAvailable", True)}
        return next((row for row in data.values() if row.get("createdByAgent") is True and row.get("project") == project
                     and row.get("deviceType") == device_type and row.get("runtime") == runtime and row.get("udid") in available), None)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        return None


def main(tool, args):
    command = [tool, *args]
    if tool == "xcrun" and args[:1] == ["simctl"]:
        tool, args = "simctl", args[1:]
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
        name, device_type, runtime = create_spec(args)
        shared = shared_device(device_type, runtime)
        if shared:
            record_created(shared["udid"], shared.get("name", name), device_type, runtime)
            print(shared["udid"])
            return 0
        result = subprocess.run(command, text=True, stdout=subprocess.PIPE)
        sys.stdout.write(result.stdout)
        if result.returncode == 0:
            token = result.stdout.strip().split()[-1] if result.stdout.strip() else ""
            record_created(token, name, device_type, runtime)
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
    if tool == "simctl" and args[:1] == ["boot"] and len(args) == 2:
        try:
            data = json.loads((Path(os.environ["HOME"]) / ".agent-bus" / "simulators.json").read_text())
            row = data.get(args[1], {})
            if row.get("createdByAgent") is True and row.get("project") == os.environ.get("RELAY_PROJECT"):
                record_created(args[1], row.get("name", ""), row.get("deviceType", ""), row.get("runtime", ""))
        except (OSError, ValueError, KeyError):
            pass
    os.execvp(command[0], command)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1], sys.argv[2:]))
