"""Read process identity and environment separately; command arguments are never ownership evidence."""
import ctypes as c
import json
import os
import struct
import sys


class BsdInfo(c.Structure):
    _fields_ = [(name, c.c_uint32) for name in (
        'flags', 'status', 'xstatus', 'pid', 'ppid', 'uid', 'gid', 'ruid',
        'rgid', 'svuid', 'svgid', 'reserved')]
    _fields_ += [('comm', c.c_char * 16), ('name', c.c_char * 32)]
    _fields_ += [(name, c.c_uint32) for name in ('nfiles', 'pgid', 'pjobc', 'tdev', 'tpgid')]
    _fields_ += [('nice', c.c_int32), ('start_sec', c.c_uint64), ('start_usec', c.c_uint64)]


class TaskInfo(c.Structure):
    _fields_ = [(name, c.c_uint64) for name in (
        'virtual', 'resident', 'total_user', 'total_system', 'threads_user', 'threads_system')]
    _fields_ += [(f'counter_{n}', c.c_int32) for n in range(12)]


class RusageInfo(c.Structure):
    _fields_ = [('uuid', c.c_uint8 * 16)] + [(name, c.c_uint64) for name in (
        'user_time', 'system_time', 'pkg_idle_wkups', 'interrupt_wkups', 'pageins', 'wired_size',
        'resident_size', 'phys_footprint', 'proc_start_abstime', 'proc_exit_abstime')]


class Timebase(c.Structure):
    _fields_ = [('numer', c.c_uint32), ('denom', c.c_uint32)]


def timebase():
    """Nanoseconds per mach time unit, the unit of the task times: not 1 on Apple silicon."""
    base = Timebase()
    query = getattr(c.CDLL(None), 'mach_timebase_info', None)
    if query is None or query(c.byref(base)) != 0:
        return 1, 1
    return base.numer, base.denom


TIMEBASE = timebase()


def processor_ms(task):
    numer, denom = TIMEBASE
    return (task.total_user + task.total_system) * numer // denom // 1_000_000


def footprint(libproc, pid):
    """What the process holds, with its compressed and swapped pages, which resident size leaves out."""
    info = RusageInfo()
    if libproc.proc_pid_rusage(pid, 0, c.byref(info)) != 0:
        return None
    return info.phys_footprint


def process_arguments(raw):
    argc = struct.unpack_from('i', raw)[0]
    end = raw.index(b'\0', 4)
    executable = raw[4:end].decode('utf-8', 'replace')
    offset = end + 1
    while offset < len(raw) and raw[offset] == 0:
        offset += 1
    argv = []
    for _ in range(argc):
        end = raw.index(b'\0', offset)
        argv.append(raw[offset:end].decode('utf-8', 'replace'))
        offset = end + 1
    return executable, argv, offset


def marker_environment(raw, offset=None):
    if offset is None:
        _, _, offset = process_arguments(raw)
    markers = {}
    allowed = {'TRANTOR_AGENT_IDENTITY', 'RELAY_SESSION', 'CLAUDE_CODE_SESSION_ID',
               'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'TRANTOR_RUN_MARKS',
               'TRANTOR_TURN_MARK'}
    for item in raw[offset:].split(b'\0'):
        key, sep, value = item.partition(b'=')
        name = key.decode('utf-8', 'replace')
        if sep and name in allowed:
            markers[name] = value.decode('utf-8', 'replace')
        if name == 'CLAUDE_CODE_MESSAGING_TOKEN' and value:
            markers['CLAUDE_CODE_MESSAGING'] = '1'
    return markers


def arguments_and_markers(libc, pid, include_environment, data):
    mib = (c.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2
    size = c.c_size_t(c.sizeof(data))
    unavailable = {'argv': None, 'executable': '', 'env': {}}
    if libc.sysctl(mib, 3, data, c.byref(size), None, 0) != 0:
        return unavailable
    try:
        raw = c.string_at(data, size.value)
        executable, argv, offset = process_arguments(raw)
        return {'executable': executable, 'argv': argv,
                'env': marker_environment(raw, offset) if include_environment else {}}
    except (ValueError, struct.error):
        return unavailable


def row_for(libproc, libc, pid, known, data):
    bsd, task = BsdInfo(), TaskInfo()
    if libproc.proc_pidinfo(pid, 3, 0, c.byref(bsd), c.sizeof(bsd)) != c.sizeof(bsd):
        return None
    if bsd.uid != os.getuid() or bsd.status == 5:
        return None
    if libproc.proc_pidinfo(pid, 4, 0, c.byref(task), c.sizeof(task)) != c.sizeof(task):
        return None
    start = f'{bsd.start_sec}:{bsd.start_usec}'
    metadata = arguments_and_markers(libc, pid, f'{pid}:{start}' not in known, data)
    after = BsdInfo()
    if libproc.proc_pidinfo(pid, 3, 0, c.byref(after), c.sizeof(after)) != c.sizeof(after):
        return None
    if (bsd.start_sec, bsd.start_usec) != (after.start_sec, after.start_usec):
        return None
    held = footprint(libproc, pid)
    return {'pid': pid, 'ppid': bsd.ppid, 'start': start, 'startedAt': bsd.start_sec * 1000,
            'rss': task.resident if held is None else held, 'cpuMs': processor_ms(task), 'command': (bsd.name or bsd.comm).decode('utf-8', 'replace'), **metadata}


def main():
    libproc = c.CDLL('/usr/lib/libproc.dylib')
    libc = c.CDLL(None)
    request = json.load(sys.stdin)
    if request.get('pid'):
        pids = [request['pid']]
    else:
        size = libproc.proc_listpids(1, 0, None, 0) + 4096
        buffer = (c.c_int * (size // 4))()
        count = libproc.proc_listpids(1, 0, buffer, c.sizeof(buffer))
        if count <= 0:
            raise RuntimeError('proc_listpids failed')
        pids = list(buffer[:count // 4])
    known = set(request.get('known', []))
    # KERN_PROCARGS2 writes only the returned byte count. Reuse one buffer across the scan.
    data = c.create_string_buffer(1024 * 1024)
    rows = [row_for(libproc, libc, pid, known, data) for pid in pids if pid > 1]
    print(json.dumps([row for row in rows if row]))


if __name__ == '__main__':
    main()
