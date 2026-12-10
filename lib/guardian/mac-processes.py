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


def marker_environment(raw):
    argc = struct.unpack_from('i', raw)[0]
    offset = raw.index(b'\0', 4) + 1
    while offset < len(raw) and raw[offset] == 0:
        offset += 1
    for _ in range(argc):
        offset = raw.index(b'\0', offset) + 1
    markers = {}
    allowed = {'TRANTOR_AGENT_IDENTITY', 'RELAY_SESSION', 'CLAUDE_CODE_SESSION_ID',
               'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT'}
    for item in raw[offset:].split(b'\0'):
        key, sep, value = item.partition(b'=')
        name = key.decode('utf-8', 'replace')
        if sep and name in allowed:
            markers[name] = value.decode('utf-8', 'replace')
        if name == 'CLAUDE_CODE_MESSAGING_TOKEN' and value:
            markers['CLAUDE_CODE_MESSAGING'] = '1'
    return markers


def environment(libc, pid):
    mib = (c.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2
    size = c.c_size_t(1024 * 1024)
    data = c.create_string_buffer(size.value)
    if libc.sysctl(mib, 3, data, c.byref(size), None, 0) != 0:
        return {}
    try:
        return marker_environment(data.raw[:size.value])
    except (ValueError, struct.error):
        return {}


def row_for(libproc, libc, pid, known):
    bsd, task = BsdInfo(), TaskInfo()
    if libproc.proc_pidinfo(pid, 3, 0, c.byref(bsd), c.sizeof(bsd)) != c.sizeof(bsd):
        return None
    if bsd.uid != os.getuid() or bsd.status == 5:
        return None
    if libproc.proc_pidinfo(pid, 4, 0, c.byref(task), c.sizeof(task)) != c.sizeof(task):
        return None
    start = f'{bsd.start_sec}:{bsd.start_usec}'
    env = {} if f'{pid}:{start}' in known else environment(libc, pid)
    after = BsdInfo()
    if libproc.proc_pidinfo(pid, 3, 0, c.byref(after), c.sizeof(after)) != c.sizeof(after):
        return None
    if (bsd.start_sec, bsd.start_usec) != (after.start_sec, after.start_usec):
        return None
    return {'pid': pid, 'ppid': bsd.ppid, 'start': start, 'startedAt': bsd.start_sec * 1000,
            'rss': task.resident, 'command': (bsd.name or bsd.comm).decode('utf-8', 'replace'), 'env': env}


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
    rows = [row_for(libproc, libc, pid, known) for pid in pids if pid > 1]
    print(json.dumps([row for row in rows if row]))


if __name__ == '__main__':
    main()
