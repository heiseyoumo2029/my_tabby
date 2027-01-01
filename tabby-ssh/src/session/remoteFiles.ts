import * as shellQuote from 'shell-quote'
import type { AuthenticatedSSHClient, Channel } from 'russh'

// russh's SFTP handle only supports sequential reads. Use a dedicated channel,
// never the user's interactive PTY. File paths and contents travel on stdin.
const program = String.raw`
import os, stat, json, base64, sys, tempfile, hashlib, secrets
def stamp(s):
    return [s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns,s.st_mode,s.st_uid,s.st_gid]
def encode(data): return base64.b64encode(data).decode('ascii')
def file_id(s): return '%s:%s' % (s.st_dev,s.st_ino)
def operate():
    req = json.loads(sys.stdin.buffer.readline(1500000))
    p = req['path']
    if not os.path.isabs(p) or os.path.realpath(p) != p or not stat.S_ISREG(os.lstat(p).st_mode):
        raise ValueError('只支持无符号链接的普通文件绝对路径')
    with os.fdopen(os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as f:
        s = os.fstat(f.fileno())
        if not stat.S_ISREG(s.st_mode): raise ValueError('不是普通文件')
        if req['op'] == 'replace':
            temp = req['temp']
            if os.path.dirname(temp) != os.path.dirname(p) or not os.path.basename(temp).startswith('.tabby-sync-'):
                raise ValueError('同步临时路径无效')
            if s.st_uid != os.geteuid() or s.st_nlink != 1 or s.st_mode & 0o7000 or os.listxattr(f.fileno()):
                raise ValueError('不能安全保留文件元数据')
            def hash_stream(stream):
                h = hashlib.sha256()
                for chunk in iter(lambda:stream.read(262144), b''): h.update(chunk)
                return h.hexdigest()
            with os.fdopen(os.open(temp,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as incoming:
                t = os.fstat(incoming.fileno())
                if not stat.S_ISREG(t.st_mode) or t.st_nlink != 1 or t.st_uid != os.geteuid():
                    raise ValueError('无效同步文件')
                if hash_stream(f) != req['digest'] or hash_stream(incoming) != req['incoming']:
                    raise ValueError('同步期间内容已变化')
                if stamp(os.lstat(p)) != stamp(s) or stamp(os.lstat(temp)) != stamp(t):
                    raise ValueError('同步期间文件已变化')
                os.fchown(incoming.fileno(), -1, s.st_gid)
                os.fchmod(incoming.fileno(), stat.S_IMODE(s.st_mode))
                os.fsync(incoming.fileno())
                backup = p + '.tabby-backup-' + secrets.token_hex(6)
                os.link(p,backup,follow_symlinks=False)
                if not os.path.samestat(s,os.lstat(backup)) or not os.path.samestat(s,os.lstat(p)) or not os.path.samestat(t,os.lstat(temp)):
                    raise ValueError('同步目标已变化，请检查备份')
                os.replace(temp,p)
                return dict(digest=req['incoming'],token=json.dumps(stamp(os.lstat(p))),backup=backup)
        if req['op'] == 'log':
            start = req['offset']
            if not isinstance(start, int) or start < -1: raise ValueError('无效偏移')
            if start == -1: start = max(0,s.st_size - 65536)
            f.seek(start)
            n = min(65536,max(0,s.st_size-start),max(0,int(req.get('limit',65536))))
            return dict(data=encode(f.read(n)), id=file_id(s), offset=start, size=s.st_size, mtime=str(s.st_mtime_ns))
        if s.st_size > 524288: raise ValueError('编辑上限 512 KiB')
        original = f.read(524289)
        if len(original) != s.st_size: raise ValueError('文件读取期间发生变化')
        digest = hashlib.sha256(original).hexdigest()
        if req['op'] == 'read':
            return dict(data=encode(original), digest=digest, token=json.dumps(stamp(s)))
        if req['op'] != 'save' or digest != req['digest'] or json.dumps(stamp(s)) != req['token']:
            raise ValueError('文件已被修改，请重新载入并合并差异')
        if s.st_uid != os.geteuid() or s.st_nlink != 1 or s.st_mode & 0o7000 or os.listxattr(f.fileno()):
            raise ValueError('为保留所有者、硬链接或扩展属性，拒绝覆盖该文件')
        data = base64.b64decode(req['data'], validate=True)
        if len(data) > 524288: raise ValueError('编辑上限 512 KiB')
        fd, temp = tempfile.mkstemp(dir=os.path.dirname(p), prefix='.tabby-edit-')
        backup = ''
        try:
            with os.fdopen(fd,'wb') as dst:
                dst.write(data)
                dst.flush()
                os.fchown(dst.fileno(), -1, s.st_gid)
                os.fchmod(dst.fileno(), stat.S_IMODE(s.st_mode))
                os.fsync(dst.fileno())
            if stamp(os.lstat(p)) != stamp(s): raise ValueError('保存冲突，请重新载入')
            if req['backup']:
                backup = p + '.tabby-backup-' + secrets.token_hex(6)
                with os.fdopen(os.open(backup,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'wb') as b:
                    b.write(original)
                    b.flush()
                    os.fsync(b.fileno())
            if stamp(os.lstat(p)) != stamp(s): raise ValueError('保存冲突，请重新载入')
            os.replace(temp,p)
            temp = ''
            return dict(digest=hashlib.sha256(data).hexdigest(), token=json.dumps(stamp(os.lstat(p))), backup=backup)
        finally:
            if temp: os.unlink(temp)
try:
    response = operate()
except Exception as e:
    response = dict(error=str(e)[:256])
print('TABBY_FILE:' + json.dumps(response))
`

type Request = { path: string } & ({ op: 'read' } | { op: 'replace', digest: string, temp: string, incoming: string } | { op: 'save', digest: string, token: string, data: string, backup: boolean } |
    { op: 'log', offset: number, limit?: number })
interface FileResult { data: string, digest: string, token: string, backup: string, id: string, size: number, offset: number, mtime: string }

export interface HostSample {
    cpu: number
    memory: number
    disk: number
    load: number
    uptime: number
    received: number
    sent: number
    elapsed: number
}

const statsProgram = String.raw`
import os, time, sys, json
sys.stdin.buffer.readline(128)
def read(path):
    with open('/proc/' + path,'r',encoding='ascii',errors='replace') as f:
        return f.read(65536)
def cpu():
    fields = [int(x) for x in read('stat').splitlines()[0].split()[1:9]]
    return sum(fields), fields[3] + fields[4]
try:
    total, idle = cpu()
    mem = {r.split(':')[0]:int(r.split()[1]) for r in read('meminfo').splitlines() if ':' in r}
    disk = os.statvfs('/')
    rx = tx = 0
    for line in read('net/dev').splitlines()[2:]:
        interface, fields = line.rsplit(':',1)
        if interface.strip() == 'lo': continue
        rx += int(fields.split()[0])
        tx += int(fields.split()[8])
    time.sleep(.15)
    after, now_idle = cpu()
    fraction = min(1,max(0,1-(now_idle-idle)/max(1,after-total)))
    reply = dict(cpu=round(100*fraction,1), memory=round(100*(1-mem['MemAvailable']/mem['MemTotal']),1),
        disk=round(100*(1-disk.f_bfree/disk.f_blocks),1), uptime=int(float(read('uptime').split()[0])),
        load=os.getloadavg()[0], received=rx, sent=tx)
except Exception:
    reply = dict(error='需要 Linux /proc 和可用的根文件系统')
print('TABBY_FILE:' + json.dumps(reply))
`

export async function readHostSample (ssh: AuthenticatedSSHClient): Promise<HostSample> {
    const start = Date.now()
    const m = await exchange(ssh, { op:'sample' }, statsProgram)
    if (![m.cpu,m.memory,m.disk].every(n => Number.isFinite(n) && n >= 0 && n <= 100) ||
        ![m.received,m.sent,m.uptime].every(n => Number.isSafeInteger(n) && n >= 0) ||
        !Number.isFinite(m.load) || m.load < 0) { throw new Error('主机指标格式无效') }
    return { cpu:m.cpu, memory:m.memory, disk:m.disk, uptime:m.uptime, load:m.load,
        received:m.received, sent:m.sent, elapsed:Math.max(0,Date.now()-start) }
}

export async function remoteFile (ssh: AuthenticatedSSHClient, request: Request): Promise<FileResult> {
    if (!request.path.startsWith('/') || /[\x00-\x1f]/.test(request.path)) { throw new Error('文件绝对路径无效') }
    return exchange(ssh, request, program)
}

async function exchange (ssh: AuthenticatedSSHClient, request: Request|{ op:'sample' }, script: string): Promise<any> {
    let channel: Channel|undefined, timer: ReturnType<typeof setTimeout>|undefined
    const subs: { unsubscribe (): void }[] = []
    let stopped = false
    const operation = async () => {
        const ch = await ssh.activateChannel(await ssh.openSessionChannel())
        if (stopped) { void ch.close().catch(() => null); throw new Error('已超时') }
        channel = ch
        const parts: Buffer[] = []
        let length = 0
        const response = new Promise<void>((resolve, reject) => {
            subs.push(ch.data$.subscribe(bytes => {
                length += bytes.length
                if (length > (request.op === 'sample' ? 8192 : 1024 * 1024)) { reject(new Error('文件响应过大')); return }
                parts.push(Buffer.from(bytes))
            }), ch.eof$.subscribe(() => resolve()), ch.closed$.subscribe(() => resolve()))
        })
        const payload = Buffer.from(JSON.stringify(request) + '\n')
        const code = 'import base64;exec(base64.b64decode("' + Buffer.from(script).toString('base64') + '"))'
        const send = async () => {
            await ch.requestExec(shellQuote.quote(['python3','-I','-c',code]))
            for (let pos = 0; pos < payload.length; pos += 32768) {
                if (stopped) { throw new Error('文件请求超时') }
                await ch.write(payload.subarray(pos, pos + 32768))
            }
        }
        await Promise.all([response,send()])
        const line = Buffer.concat(parts).toString().split(/\r?\n/).find(v => v.startsWith('TABBY_FILE:'))
        if (!line) { throw new Error('需要 Linux Python 3 和 SSH exec，且 SFTP 与终端路径一致') }
        const info = JSON.parse(line.slice(11))
        if (info.error) { throw new Error(String(info.error)) }
        if (request.op === 'sample') { return info }
        if ((request.op === 'read' || request.op === 'log') && typeof info.data !== 'string') { throw new Error('文件响应无效') }
        if (request.op === 'log') {
            if (!Number.isSafeInteger(info.offset) || info.offset < 0 || !Number.isSafeInteger(info.size) ||
                info.size < 0 || !/^\d+:\d+$/.test(info.id) || info.data.length > 87400) { throw new Error('日志范围无效') }
        } else if (!/^[a-f0-9]{64}$/.test(info.digest) || typeof info.token !== 'string') { throw new Error('文件版本无效') }
        return info as FileResult
    }
    try {
        return await Promise.race([operation(), new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(request.op === 'sample' ? '主机采样超时' : '文件操作超时，保存结果请重新核对')), request.op === 'sample' ? 8000 : 30000)
        })])
    } finally {
        stopped = true
        clearTimeout(timer)
        subs.forEach(s => s.unsubscribe())
        void channel?.close().catch(() => null)
    }
}

export function editableText (encoded: string): { text: string, eol: string, bom: boolean } {
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.length > 524288 || bytes.includes(0)) { throw new Error('仅可编辑不超过 512 KiB 的 UTF-8 文本') }
    const bom = bytes.subarray(0,3).equals(Buffer.from([239,187,191]))
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const eol = text.includes('\r\n') ? '\r\n' : text.includes('\r') ? '\r' : '\n'
    if (/[\r\n]/.test(text.split(eol).join(''))) { throw new Error('检测到混合换行符，为避免意外转换，未进入编辑') }
    return { text: text.split(eol).join('\n'), eol, bom }
}
