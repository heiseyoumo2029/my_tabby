// Exercise the production driver and packed Python peer against the CI loopback sshd.
const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const ts = require('typescript')
const russh = require('russh')
const dir = 'tabby-electron/src/transfers/'
function load (file, deps) {
    const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText
    const out = {}
    new Function('require', 'exports', js)(name => deps[name] ?? require(name), out)
    return out
}

async function main () {
    const { FileTransfer } = load('tabby-core/src/api/platform.ts', {})
    const peer = load(dir + 'peer.ts', { './peer.py': fs.readFileSync(dir + 'peer.py', 'utf8') })
    const { ResumableTransfer } = load(dir + 'resumable.ts', { 'tabby-core': { FileTransfer }, './peer': peer })
    const { sealRecord, openRecord } = load('tabby-electron/src/services/privateRecord.ts',{})
    const store = { isEncryptionAvailable:()=>true, getSelectedStorageBackend:()=> 'gnome_libsecret',
        encryptString:s => Buffer.from(s), decryptString:b => b.toString() }
    assert.throws(() => sealRecord({...store,getSelectedStorageBackend:()=> 'basic_text'}, 'host', 'private'))
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tabby-resume-'))
    const key = await russh.KeyPair.parse(fs.readFileSync(process.env.TEST_SSH_KEY, 'utf8'))
    async function connect () {
        const transport = await russh.SshTransport.newSocket('127.0.0.1:' + process.env.TEST_SSH_PORT)
        const client = await russh.SSHClient.connect(transport, async () => true)
        return client.authenticateWithKeyPair(os.userInfo().username, key, null)
    }
    let ssh = await connect(), linked, sftp
    async function checkSftp (p, size) {
        if (linked !== ssh) {
            sftp = await ssh.activateSFTP(await ssh.openSessionChannel())
            linked = ssh
        }
        const st = await sftp.stat(p)
        assert.equal(st.type, 1) // russh SFTPFileType.File is a TypeScript-only const enum
        assert.equal(st.size, size)
    }
    try {
        // Use the same isolated sshd and the production clipboard SFTP writer.
        const { SFTPSession } = load('tabby-ssh/src/session/sftp.ts', { 'tabby-core': { FileTransfer } })
        sftp = await ssh.activateSFTP(await ssh.openSessionChannel())
        linked = ssh
        const writer = new SFTPSession(sftp, { get: () => ({ create: () => ({ info () {}, debug () {} }) }) })
        const screenshot = path.join(tmp, 'clipboard.png')
        const png = randomBytes(8192)
        await writer.uploadBuffer(screenshot, png)
        assert.equal(fs.statSync(screenshot).mode & 0o777, 0o600)
        await assert.rejects(writer.uploadBuffer(screenshot, randomBytes(8)))
        assert.deepEqual(fs.readFileSync(screenshot), png)
        for (const direction of ['upload', 'download']) {
            const source = path.join(tmp, direction + " '中文;$source")
            let index = 0
            const down = direction === 'download'
            const make = () => {
                const target = path.join(tmp, direction + '-' + ++index)
                const errors = []
                const t = new ResumableTransfer(direction, down ? target : source, down ? source : target, () => ssh, e => errors.push(e), checkSftp)
                return { t, target, errors }
            }
            const bytes = randomBytes(2 * peer.BLOCK + 117)
            fs.writeFileSync(source, bytes)
            for (const interrupt of ['pause', 'disconnect', 'restart']) {
                let { t, target, errors } = make()
                const progress = t.increaseProgress.bind(t)
                let cut = false, lost
                t.increaseProgress = n => {
                    progress(n)
                    if (!cut) {
                        cut = true
                        if (interrupt !== 'disconnect') { t.control() } else { lost = ssh.disconnect() }
                    }
                }
                await t.run()
                assert.ok(!t.isComplete() && !fs.existsSync(target))
                assert.equal(t.getCompletedBytes(), peer.BLOCK, errors.join("; "))
                assert.equal(t.canRetry(), interrupt === 'disconnect')
                if (lost) { await lost; ssh = await connect() }
                if (interrupt === 'restart') {
                    const record = sealRecord(store,'endpoint',JSON.stringify(t.checkpoint()))
                    assert.equal(record.includes(Buffer.from(source)),false)
                    assert.throws(() => openRecord(store,'wrong endpoint',record))
                    const altered = Buffer.from(record)
                    altered[altered.length-1] ^= 1
                    assert.throws(() => openRecord(store,'endpoint',altered))
                    const checkpoint = JSON.parse(openRecord(store,'endpoint',record))
                    t = new ResumableTransfer(direction,down ? target : source,down ? source : target,()=>ssh,e=>errors.push(e),checkSftp)
                    assert.throws(() => t.restore({...checkpoint, token:'../invalid'}))
                    t.restore(checkpoint)
                }
                const offsets = []
                const request = peer.TransferPeer.prototype.request
                peer.TransferPeer.prototype.request = function (msg, ...rest) {
                    if (msg.op === 'read' || msg.op === 'write') { offsets.push(msg.offset) }
                    return request.call(this, msg, ...rest)
                }
                try { if (interrupt === 'disconnect') { await t.retry() } else { await t.run() } } finally { peer.TransferPeer.prototype.request = request }
                assert.equal(t.canRetry(), false)
                assert.ok(t.isComplete(), errors.join('; '))
                assert.deepEqual(offsets, [peer.BLOCK, 2 * peer.BLOCK])
                assert.deepEqual(fs.readFileSync(target), bytes)
            }

            const { t, errors } = make()
            const progress = t.increaseProgress.bind(t)
            t.increaseProgress = n => { progress(n); t.control() }
            await t.run()
            fs.appendFileSync(source, 'changed')
            await t.run()
            assert.ok(!t.isComplete() && errors.some(e => /源文件已变化/.test(e)))

            const corrupt = make()
            const advance = corrupt.t.increaseProgress.bind(corrupt.t)
            let first = true
            corrupt.t.increaseProgress = n => { advance(n); if (first) { first = false; corrupt.t.control() } }
            const seen = new Set(fs.readdirSync(tmp))
            await corrupt.t.run()
            const partial = fs.readdirSync(tmp).find(name => !seen.has(name) && name.endsWith('.part'))
            assert.ok(partial)
            const fd = fs.openSync(path.join(tmp, partial), 'r+')
            try { fs.writeSync(fd, Buffer.from([bytes[0] ^ 255]), 0, 1, 0) } finally { fs.closeSync(fd) }
            await corrupt.t.run()
            assert.ok(!corrupt.t.isComplete() && !fs.existsSync(corrupt.target))
            assert.match(corrupt.errors.join(' '), /checksum|校验/)

            const conflict = make()
            fs.writeFileSync(conflict.target, 'original')
            await conflict.t.run()
            assert.ok(!conflict.t.isComplete())
            assert.equal(fs.readFileSync(conflict.target, 'utf8'), 'original')
            const empty = make()
            fs.truncateSync(source, 0)
            await empty.t.run()
            assert.ok(empty.t.isComplete(), empty.errors.join('; '))
            assert.equal(fs.statSync(empty.target).size, 0)
        }
        console.log('Both directions: real SSH disconnect, pause, resumed wire offsets, source changes, existing destination and empty file passed')
    } finally { await ssh.disconnect(); fs.rmSync(tmp, { recursive: true, force: true }) }
}
main().catch(e => { console.error(e); process.exitCode = 1 })
