#!/usr/bin/env python3
"""Run named IOS-STANDARD test classes on one explicit simulator (#14970).

Every run names its classes with --only and its simulator with --device; an unfiltered run is
refused. Generated project, DerivedData, results, logs and captures stay under the worktree's
.agent-bus-out/ios-standard/. One run holds the build slot at a time, and the runner stops only what it
started: its own xcodebuild, and the simulator if this run booted it.

  run-ios-standard-drill.py --device <udid> --only IOSShellTests
  run-ios-standard-drill.py --device <udid> --only DuoSplitScreensTests --pose open
  run-ios-standard-drill.py --device <udid> --build-only
"""
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import threading
import time

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[4]
IOS = ROOT / "ios"
OUT = ROOT / ".agent-bus-out/ios-standard"
TARGETS = {
    "TrantorCompanionTests": IOS / "AppTests",
    "IOSStandardFeaturesTests": IOS / "Packages/Features/Tests/FeaturesTests",
    "IOSStandardStoreTests": IOS / "Packages/TrantorStore/Tests/TrantorStoreTests",
    "IOSStandardUITests": IOS / "Packages/Features/Tests/FeaturesUITests",
}
UI_RUNNER_BUNDLE = "ai.trantor.iosstandard.ui.tests.xctrunner"
DUO_NAME = "Trantor Duo 13"
# Shared by every checkout on this Mac, so builds never run concurrently.
LOCKS = Path("/tmp/trantor-sim-locks")
POSE_CONTROLS = {"open": (7, "Open"), "closed": (5, "Closed"), "half-fold": (6, "Partially Open")}


def class_targets():
    """Map each XCTestCase class to the IOS-STANDARD target whose directory holds it."""
    found = {}
    for target, directory in TARGETS.items():
        for source in directory.glob("*.swift"):
            for name in re.findall(r"^\s*(?:final\s+)?class\s+(\w+)\s*:\s*XCTestCase", source.read_text(), re.M):
                found[name] = target
    return found


def selectors(only, known):
    out = []
    for item in only:
        name = item.split("/")[0]
        if not re.fullmatch(r"\w+(/\w+)?", item):
            raise SystemExit(f"--only takes Class or Class/testMethod, not {item!r}")
        if name not in known:
            raise SystemExit(f"--only {name}: no such test class in the IOS-STANDARD targets")
        out.append(f"{known[name]}/{item}")
    return out


def device_record(udid):
    devices = json.loads(subprocess.check_output(["xcrun", "simctl", "list", "devices", "--json"]))
    for group in devices["devices"].values():
        for device in group:
            if device["udid"] == udid:
                return device
    raise SystemExit(f"--device {udid}: no such simulator")


def hold_device(udid):
    """Serialize Xcode builds across every checkout; released when the process exits."""
    LOCKS.mkdir(parents=True, exist_ok=True)
    lock = open(LOCKS / "xcodebuild.lock", "w")
    deadline = time.monotonic() + 1800
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return lock
        except BlockingIOError:
            if time.monotonic() > deadline:
                raise SystemExit(f"Build slot stayed in use for 30 minutes")
            print(f"Waiting for build slot: another run holds it", flush=True)
            time.sleep(15)


def device_hub(button, expected_help):
    """Select the Duo in Device Hub's sidebar if another simulator is shown, then click one pose/rotate control."""
    script = f'''with timeout of 15 seconds
 tell application "System Events" to tell process "DeviceHub"
  if name of window 1 does not contain "{DUO_NAME}" then
   set ol to outline 1 of scroll area 1 of group 1 of splitter group 1 of group 1 of splitter group 1 of group 1 of window 1
   repeat with r in rows of ol
    try
     if (value of static text 1 of UI element 1 of r) is "{DUO_NAME}" then select r
    end try
   end repeat
   repeat 15 times
    if name of window 1 contains "{DUO_NAME}" then exit repeat
    delay 0.2
   end repeat
  end if
  if name of window 1 does not contain "{DUO_NAME}" then error "Select {DUO_NAME} in Device Hub"
  set controls to group 3 of splitter group 1 of group 1 of splitter group 1 of group 1 of window 1
  if help of button {button} of controls is not "{expected_help}" then error "Device Hub control changed"
  click button {button} of controls
 end tell
end timeout'''
    try:
        subprocess.run(["osascript", "-e", script], cwd=ROOT, check=True, capture_output=True, text=True, timeout=30)
    except subprocess.CalledProcessError as error:
        print((error.stderr or "Device Hub automation failed").strip(), file=sys.stderr, flush=True)
        if os.environ.get("HERDR_ENV") and re.search(r"-1719|-25211|assistive access", error.stderr or ""):
            print("Device Hub needs Accessibility, which a herdr pane lacks: "
                  "run this through ~/.agent-bus/bin/term-run -- <command>", file=sys.stderr, flush=True)
        raise


def watch(log_path, udid, captures, stop, errors, display):
    """Answer DUO_ROTATE and DUO_CAPTURE lines from UI tests: rotate in Device Hub, capture the open display."""
    cursor = 0
    try:
        while not stop.is_set():
            with log_path.open() as source:
                source.seek(cursor)
                lines = source.readlines()
                cursor = source.tell()
            for line in lines:
                if line.strip() == "DUO_ROTATE":
                    try:
                        device_hub(4, "Rotate Right")
                    except subprocess.CalledProcessError as error:
                        errors.append("Device Hub rotate refused: " + (error.stderr or "").strip())
                match = re.fullmatch(r"DUO_CAPTURE ([a-z0-9-]+)\n", line)
                if match:
                    captures.mkdir(parents=True, exist_ok=True)
                    subprocess.run(["xcrun", "simctl", "io", udid, "screenshot", *display,
                                    str(captures / (match[1] + ".png"))], cwd=ROOT, check=True, capture_output=True)
                    container = subprocess.check_output(["xcrun", "simctl", "get_app_container", udid,
                                                         UI_RUNNER_BUNDLE, "data"], text=True).strip()
                    (Path(container) / "tmp" / ("duo-captured-" + match[1])).touch()
            stop.wait(0.2)
    except Exception as error:  # reported after the run; the test's own wait fails visibly too
        errors.append(str(error))


def summarize(log_path):
    text = log_path.read_text(errors="replace")
    for line in text.splitlines():
        if re.search(r"Test Case .* (passed|failed)|error: |Executed \d+ tests?|\*\* (TEST|BUILD) \w+ \*\*", line):
            print(line, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--device", required=True, help="simulator udid; never chosen for you")
    parser.add_argument("--only", action="append", default=[], help="Class or Class/testMethod; repeatable")
    parser.add_argument("--build-only", action="store_true", help="build the app for the device, run no tests")
    parser.add_argument("--pose", choices=sorted(POSE_CONTROLS), help=f"set the {DUO_NAME} pose in Device Hub first")
    parser.add_argument("--result-name", help="filename stem for the log and xcresult")
    args = parser.parse_args()
    if not args.only and not args.build_only:
        raise SystemExit("Refusing an unfiltered test run: name classes with --only")
    if args.only and args.build_only:
        raise SystemExit("--build-only runs no tests; drop --only")
    selected = selectors(args.only, class_targets()) if args.only else []
    name = args.result_name or ("build" if args.build_only else "-".join(item.replace("/", ".") for item in args.only))
    if Path(name).name != name:
        raise SystemExit("--result-name must be a filename, not a path")

    lock = hold_device(args.device)
    record = device_record(args.device)
    if args.pose and record["name"] != DUO_NAME:
        raise SystemExit(f"--pose needs the {DUO_NAME} simulator, not {record['name']}")
    OUT.mkdir(parents=True, exist_ok=True)
    project_dir = OUT / "project"
    project_dir.mkdir(exist_ok=True)
    # A copy of the real manifest with its ios/-relative paths made absolute, so the project lands here.
    spec = (IOS / "project.yml").read_text()
    spec = re.sub(r"^(\s*(?:- )?path: |\s*INFOPLIST_FILE: |\s*CODE_SIGN_ENTITLEMENTS: )(?![/$])(\S+)$",
                  lambda m: m[1] + str(IOS / m[2]), spec, flags=re.M)
    wrapper = project_dir / "project.yml"
    wrapper.write_text(spec)
    subprocess.run(["xcodegen", "generate", "--spec", str(wrapper)], cwd=ROOT, check=True, stdout=subprocess.DEVNULL)
    result = OUT / f"{name}.xcresult"
    log_path = OUT / f"{name}.log"
    if result.exists():
        stamp = time.strftime("%Y%m%d-%H%M%S")
        result.rename(OUT / f"{name}-{stamp}.xcresult")
    booted_here = False
    try:
        if record["state"] != "Booted":
            subprocess.run(["xcrun", "simctl", "boot", args.device], cwd=ROOT, check=True)
            booted_here = True
        subprocess.run(["xcrun", "simctl", "bootstatus", args.device, "-b"], cwd=ROOT, check=True, stdout=subprocess.DEVNULL)
        if args.pose:
            device_hub(*POSE_CONTROLS[args.pose])
            time.sleep(3)
    except BaseException:
        if booted_here:
            subprocess.run(["xcrun", "simctl", "shutdown", args.device], cwd=ROOT, check=False)
        lock.close()
        raise

    command = ["nice", "-n", "15", "xcodebuild", "-project", str(project_dir / "TrantorCompanion.xcodeproj"),
               "-scheme", "TrantorCompanion" if args.build_only else "IOSStandard",
               "-destination", f"platform=iOS Simulator,id={args.device}", "-sdk", "iphonesimulator",
               "-derivedDataPath", str(OUT / "DerivedData"), "-jobs", "4", "-parallel-testing-enabled", "NO",
               "CODE_SIGNING_ALLOWED=NO"]
    if args.build_only:
        command += ["build"]
    else:
        command += ["-resultBundlePath", str(result),
                    "-collect-test-diagnostics", "never", "test"] + ["-only-testing:" + item for item in selected]

    stop, errors = threading.Event(), []
    # Open, the lit display is primary-1 and the default one is the dark closed display; closed is the reverse.
    display = ["--display=primary" if args.pose == "closed" else "--display=primary-1"]
    process = None

    def interrupt(signum, _frame):
        if process and process.poll() is None:
            process.send_signal(signal.SIGINT)
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupt)
    exit_code = 1
    try:
        with log_path.open("w") as log:
            process = subprocess.Popen(command, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT)
            watcher = threading.Thread(target=watch, args=(log_path, args.device, OUT / "captures" / name, stop, errors, display), daemon=True)
            watcher.start()
            exit_code = process.wait()
    except KeyboardInterrupt:
        exit_code = 130
    finally:
        stop.set()
        if process and process.poll() is None:
            process.send_signal(signal.SIGINT)
            try:
                process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                process.kill()
        if booted_here:
            subprocess.run(["xcrun", "simctl", "shutdown", args.device], cwd=ROOT, check=False)
        lock.close()
    summarize(log_path)
    for error in errors:
        print("Duo control/capture failed: " + error, file=sys.stderr)
    print(f"{name}: exit {exit_code}; log {log_path}" + ("" if args.build_only else f"; result {result}"), flush=True)
    return exit_code or (1 if errors else 0)


if __name__ == "__main__":
    sys.exit(main())
