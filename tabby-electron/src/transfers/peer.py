"""Single-file peer over a non-PTY SSH exec channel. One bounded request at a time."""
import base64
import fcntl
import hashlib
import json
import os
import re
import stat
import sys

BLOCK = 512 * 1024


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def receive():
    line = sys.stdin.buffer.readline(2 * BLOCK)
    if not line:
        raise EOFError()
    require(line.endswith(b'\n'), 'invalid request')
    return json.loads(line)


def reply(value):
    print(json.dumps({'ok': value}, separators=(',', ':')), flush=True)


def identity(st):
    return '%s:%s' % (st.st_dev, st.st_ino)


def stamp(st):
    return '%s:%s:%s:%s' % (identity(st), st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def open_file(path, flags, mode):
    fd = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    file = os.fdopen(fd, mode)
    require(stat.S_ISREG(os.fstat(fd).st_mode), 'not a regular file')
    return file


def digest(file):
    file.seek(0)
    h = hashlib.sha256()
    for data in iter(lambda: file.read(BLOCK), b''):
        h.update(data)
    return h.hexdigest()


def serve():
    setup = receive()
    path = setup['path']
    require(os.path.isabs(path), 'absolute path required')
    upload = setup['direction'] == 'upload'
    require(upload or setup['direction'] == 'download', 'invalid direction')
    if upload:
        require(re.fullmatch('[0-9a-f]{32}', setup['token']), 'invalid token')
        stage = os.path.join(os.path.dirname(path), '.tabby-' + setup['token'] + '.part')
        previous = setup.get('id')
        if os.path.lexists(path) and not setup.get('discard'):
            # A disconnect after commit may lose the receipt. Never adopt a same-name file.
            require(previous and identity(os.lstat(path)) == previous and setup.get('digest'),
                    'target already exists')
            with open_file(path, os.O_RDONLY, 'rb') as file:
                require(digest(file) == setup['digest'], 'published file changed')
            reply({'published': True})
            return
        flags = os.O_RDWR if previous else os.O_CREAT | os.O_EXCL | os.O_RDWR
        file = open_file(stage, flags, 'r+b')
    else:
        file = open_file(path, os.O_RDONLY, 'rb')
    with file:
        fd = file.fileno()
        st = os.fstat(fd)
        if upload:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            require(st.st_nlink == 1 and (not previous or identity(st) == previous), 'partial file replaced')
        reply({'id': identity(st), 'stamp': stamp(st), 'size': st.st_size, 'mtime': st.st_mtime_ns // 10**9})
        while True:
            req = receive()
            op = req['op']
            if op == 'prefix' and upload:
                remaining = req['size']
                require(type(remaining) is int and 0 < remaining <= st.st_size, 'invalid prefix')
                h = hashlib.sha256()
                file.seek(0)
                while remaining:
                    chunk = file.read(min(remaining, BLOCK))
                    require(chunk, 'prefix truncated')
                    h.update(chunk)
                    remaining -= len(chunk)
                reply(h.hexdigest())
                continue
            if op == 'pause':
                file.close()  # release the lock before allowing immediate resume
                reply(True)
                return
            if op in ('write', 'read'):
                off = req['offset']
                require(type(off) is int and 0 <= off <= os.fstat(fd).st_size, 'invalid offset')
                file.seek(off)
            if op == 'write' and upload:
                data = base64.b64decode(req['data'], validate=True)
                require(0 < len(data) <= BLOCK, 'invalid block')
                require(file.write(data) == len(data), 'short write')
                file.flush()
                os.fsync(fd)
                reply(off + len(data))
            elif op == 'read' and not upload:
                size = req['size']
                require(type(size) is int and 0 < size <= BLOCK, 'invalid block')
                reply(base64.b64encode(file.read(size)).decode('ascii'))
            elif op == 'verify' and not upload:
                require(stamp(os.stat(path, follow_symlinks=False)) == stamp(st) and
                        stamp(os.fstat(fd)) == stamp(st), 'source changed')
                reply(True)
            elif op == 'publish' and upload:
                require(os.fstat(fd).st_size == req['size'] and digest(file) == req['digest'],
                        'partial file checksum mismatch')
                require(identity(os.lstat(stage)) == identity(st), 'partial file replaced')
                os.link(stage, path, follow_symlinks=False)  # fail if target exists
                os.unlink(stage)
                reply(True)
                return
            elif op == 'discard' and upload:
                require(identity(os.lstat(stage)) == identity(st), 'partial file replaced')
                os.unlink(stage)
                reply(True)
                return
            else:
                raise ValueError('unsupported request')


try:
    serve()
except EOFError:
    pass
except Exception as error:
    print(json.dumps({'error': str(error)[:400]}), flush=True)
