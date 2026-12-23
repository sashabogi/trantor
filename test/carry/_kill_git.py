"""Stop the real Git executable at exec, then kill only that spawned PID."""
import ctypes
import os
import signal
import sys

libc = ctypes.CDLL(None, use_errno=True)

def trace(request, pid, value=0):
    if libc.ptrace(request, pid, None, value) == -1:
        raise OSError(ctypes.get_errno(), "ptrace failed")

child = os.fork()
if child == 0:
    os.setpgid(0, 0)
    trace(0, 0)  # PTRACE_TRACEME: only this child is traced.
    os.execvpe(sys.argv[1], sys.argv[1:], os.environ)
alive = True
try:
    while True:
        _, status = os.waitpid(child, 0)
        if os.WIFEXITED(status) or os.WIFSIGNALED(status):
            raise RuntimeError("fixture exited before reaching Git")
        executable = os.readlink(f"/proc/{child}/exe")
        if os.path.basename(executable) == "git":
            os.kill(child, signal.SIGKILL)
            os.waitpid(child, 0)
            alive = False
            print(f"CARRY_TEST_KILLED_GIT={child}", file=sys.stderr)
            sys.exit(137)
        trace(0x4200, child, 0x10)  # PTRACE_SETOPTIONS / PTRACE_O_TRACEEXEC.
        trace(7, child)  # PTRACE_CONT, suppress only the tracer's stop signal.
finally:
    if alive:
        try:
            waited, _ = os.waitpid(child, os.WNOHANG)
            if waited == 0:
                os.kill(child, signal.SIGKILL)
                os.waitpid(child, 0)
        except ChildProcessError:
            pass
