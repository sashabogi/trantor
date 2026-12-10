# Seat memory limits on Linux

On Linux hosts running systemd with the cgroup v2 memory controller, the crew runner starts each agent turn in a
separate scope with `MemoryMax=8G`, `MemorySwapMax=0`, and `OOMPolicy=kill`.
The runner stays outside that scope. An out-of-memory kill ends the agent and
its descendants; the runner reports `out-of-memory` and parks with its messages
still owed. A scope that cannot start parks as `memory-isolation`; the runner
does not retry the agent without a cap. Ordinary exit 137 is not OOM evidence.

Configure limits in the machine's `config.json`:

```json
{
  "seatMemory": {
    "default": "8G",
    "providers": { "zai-coding-plan": "6G", "openai": "8G" },
    "herdrMax": "4G",
    "totalMax": "24G",
    "required": true
  }
}
```

Provider keys are `anthropic`, `openai`, and `moonshot` for the native Claude,
Codex, and Kimi drivers; other drivers use the provider prefix of the model ID.
Sizes accept positive integer bytes or the binary suffixes `K`, `M`, `G`, `T`.
The runner reads configuration at startup. `required` also attempts isolation
on Linux without a detected systemd manager, so missing systemd parks the seat.
Without `required`, non-systemd Linux hosts keep their existing launch behavior.
Other operating systems keep their existing launch behavior.

Preview the host budget with:

```sh
node deploy/install-seat-memory.mjs --dry-run --config /path/to/config.json
```

This command only prints files. It never writes units, reloads systemd, or
restarts herdr. The proposed herdr drop-in caps herdr and its runners at 4 GiB;
the separate `trantor-seats.slice` caps all agent scopes together at 24 GiB.
Review these budgets against RAM used by other services and the operating
system before installing. Per-seat caps alone do not bound aggregate usage.

Deploy the runner before installing the host budget. Let older turns finish
and relaunch their runners before applying the herdr cap: existing agents still
belong to herdr's cgroup. After installing the printed files, reload systemd;
herdr does not need a restart. The installer does not change other services.

Root runners use the system manager. Non-root runners use their user manager;
its memory controller must be delegated, and the slice budget must be installed
in that manager's unit directory. A system slice does not cap user-manager
scopes. The printed herdr drop-in targets the system service.

Scopes inherit the turn's working directory, environment and terminal streams.
The runner reads the scope's `Result=oom-kill` before stopping and releasing
that turn's scope. See [systemd scopes](https://www.freedesktop.org/software/systemd/man/252/systemd.scope.html)
and [systemd-run](https://www.freedesktop.org/software/systemd/man/252/systemd-run.html).
