/* Run with: node tabby-ssh/test/tabTransfer.test.cjs */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')

class FileTransfer {
    constructor () { this.bytes = 0; this.cancelled = false }
    increaseProgress (bytes) { this.bytes += bytes }
    isCancelled () { return this.cancelled }
    cancel () { this.cancelled = true; this.close() }
    setStatus (s) { this.status = s }
    getStatus () { return this.status || '' }
}
const source = fs.readFileSync('tabby-ssh/src/session/tabTransfer.ts', 'utf8')
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
const moduleExports = {}
vm.runInNewContext(js, {
    exports: moduleExports,
    require: name => name === 'russh' ? { OPEN_READ: 1, OPEN_WRITE: 2, OPEN_CREATE: 8 } : ['crypto', 'path'].includes(name) ? require(name) : { FileTransfer },
})
const { TabFileTransfer } = moduleExports

function fixture (content, options = {}) {
    const files = new Map([['/from', Buffer.from(content)]])
    if (options.existing) files.set('/to', Buffer.from('original'))
    const source = {
        async open () {
            let offset = 0
            return {
                async read () {
                    const chunk = files.get('/from').subarray(offset, offset + 3)
                    offset += chunk.length
                    return chunk
                },
                async close () {},
            }
        },
    }
    const destination = {
        async open (name, flags) {
            assert.equal(flags, 2 | 8 | 0x20)
            if (files.has(name)) throw Error('already exists')
            files.set(name, Buffer.alloc(0))
            return {
                async write (chunk) {
                    if (options.failWrite) throw Error('write failed')
                    files.set(name, Buffer.concat([files.get(name), chunk]))
                    if (options.cancel) options.cancel()
                },
                async close () {},
            }
        },
        async unlink (name) { files.delete(name) },
    }
    return { files, source, destination }
}

async function main () {
    const file = { name: 'test', fullPath: '/from', size: 6 }
    let f = fixture('abcdef')
    let t = new TabFileTransfer(file)
    await t.run(f.source, f.destination, '/to')
    assert.equal(f.files.get('/to').toString(), 'abcdef')
    assert.equal(t.bytes, 6)
    assert.equal(t.isComplete(), true)

    f = fixture('abcdef')
    t = new TabFileTransfer(file)
    t.enablePause()
    t.control()
    const paused = t.run(f.source, f.destination, '/to')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(t.getControlLabel(), '继续')
    assert.equal(t.bytes, 0)
    t.control()
    await paused
    assert.equal(t.bytes, 6)
    assert.equal(t.getControlLabel(), '')

    f = fixture('abcdef', { existing: true })
    t = new TabFileTransfer(file)
    await assert.rejects(t.run(f.source, f.destination, '/to'), /already exists/)
    assert.equal(f.files.get('/to').toString(), 'original')

    f = fixture('abcdef', { failWrite: true })
    t = new TabFileTransfer(file)
    await assert.rejects(t.run(f.source, f.destination, '/to'), /write failed/)
    assert.equal(f.files.has('/to'), false)

    t = new TabFileTransfer(file)
    f = fixture('abcdef', { cancel: () => t.cancel() })
    await assert.rejects(t.run(f.source, f.destination, '/to'), /cancelled/)
    assert.equal(f.files.has('/to'), false)

    t = new TabFileTransfer({ ...file, size: 0 })
    f = fixture('')
    await t.run(f.source, f.destination, '/to')
    assert.equal(t.isComplete(), true)
    assert.equal(f.files.get('/to').length, 0)

    const directories = new Set()
    const copied = new Map()
    const source = {
        readdir: async p => p === '/source' ? [
            { name: 'sub', fullPath: '/source/sub', isDirectory: true },
            { name: 'a', fullPath: '/source/a', size: 2 },
        ] : [{ name: 'b', fullPath: '/source/sub/b', size: 2 }],
        open: async () => {
            let read = false
            return { read: async () => read ? Buffer.alloc(0) : (read = true, Buffer.from('ok')), close: async () => {} }
        },
    }
    const destination = {
        mkdir: async p => { if (directories.has(p)) throw Error('exists'); directories.add(p) },
        rmdir: async p => directories.delete(p),
        unlink: async p => copied.delete(p),
        open: async p => ({ write: async data => copied.set(p, Buffer.from(data)), close: async () => {} }),
    }
    const folder = { name: 'source', fullPath: '/source', isDirectory: true, size: 0 }
    t = new TabFileTransfer(folder)
    await t.run(source, destination, '/target/source')
    assert.equal(t.getSize(), 4)
    assert.equal(t.bytes, 4)
    assert.equal(copied.get('/target/source/sub/b').toString(), 'ok')
    assert.equal(t.isComplete(), true)
    await assert.rejects(new TabFileTransfer(folder).run(source, destination, '/target/source'), /exists/)
    assert.equal(copied.get('/target/source/a').toString(), 'ok')
    // Realistic SFTP directory listings; inject a lost response during the second file.
    const { DirectoryJournal, RepairDirectoryTransfer } = moduleExports
    const path = require('node:path').posix
    function tree (items) {
        const nodes = new Map(items)
        const opens = []
        const attr = p => ({ fullPath: p, name: path.basename(p), isDirectory: nodes.get(p) === null,
            isSymlink: false, size: nodes.get(p)?.length || 0, modified: new Date(1000) })
        return { opens, nodes,
            stat: async p => attr(p),
            readdir: async p => [...nodes.keys()].filter(k => path.dirname(k) === p).map(attr),
            mkdir: async p => { if (nodes.has(p)) throw Error('exists'); nodes.set(p, null) },
            unlink: async p => { nodes.delete(p) },
            open: async (p, flags) => {
                let read = false
                if (flags !== 1) {
                    if (nodes.has(p)) throw Error('exists')
                    opens.push(p)
                    nodes.set(p, '')
                }
                return { close: async () => {}, read: async () => read ? Buffer.alloc(0) : (read = true, Buffer.from(nodes.get(p))),
                    write: async bytes => { nodes.set(p, bytes.toString()); if (p === '/out/b' && fail) throw Error('network') } }
            } }
    }
    let fail = true
    const src = tree([['/src', null], ['/src/a', 'aa'], ['/src/b', 'bb']])
    const dst = tree([])
    const j = new DirectoryJournal({ name: 'src', fullPath: '/src', isDirectory: true }, '/out')
    await assert.rejects(new RepairDirectoryTransfer(j).run(src, dst, '/out'), /network/)
    assert.deepEqual([...j.entries].map(e => e.state), ['done', 'failed'])
    fail = false
    src.nodes.set('/src/b', 'changed')
    await assert.rejects(new RepairDirectoryTransfer(j).run(src, dst, '/out'), /冲突/)
    assert.equal(dst.nodes.has('/out/b'), false)
    src.nodes.set('/src/b', 'bb')
    dst.nodes.set('/out/b', 'foreign')
    await assert.rejects(new RepairDirectoryTransfer(j).run(src, dst, '/out'), /冲突/)
    assert.equal(dst.nodes.get('/out/b'), 'foreign')
    dst.nodes.delete('/out/b')
    await new RepairDirectoryTransfer(j).run(src, dst, '/out')
    assert.equal(dst.opens.filter(p => p === '/out/a').length, 1)
    assert.equal(dst.nodes.get('/out/b'), 'bb')
    console.log('tabTransfer: file and directory transfer tests passed')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
