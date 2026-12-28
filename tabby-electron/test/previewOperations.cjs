const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const ts = require('typescript')
function load (file, deps) {
    const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: {
        target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS, experimentalDecorators: true,
    } }).outputText
    const out = {}
    Function('exports', 'require', js)(out, name => name in deps ? deps[name] : {})
    return out
}

test('recent history resolves saved identities in the active environment only', async () => {
    const { ProfilesService } = load('tabby-core/src/services/profiles.service.ts', {
        '@angular/core': { Injectable: () => () => {}, Inject: () => () => {} },
    })
    const svc = Object.create(ProfilesService.prototype)
    const p = { id: 'ssh:a', name: 'A', options: { password: 'not-in-history' } }
    const config = svc.config = { activeEnvironmentId: 'A', store: { profiles: [p], recentProfileIds: [], terminal: { showRecentProfiles: 3 } }, save: async () => {} }
    svc.openNewTabForProfile = async () => {}
    await svc.launchProfile(p); await svc.launchProfile(p); await svc.launchProfile({ name: 'ad hoc', options: p.options })
    assert.deepEqual(config.store.recentProfileIds, ['ssh:a'])
    config.store.profiles = [{ ...p, name: 'renamed' }]
    assert.equal(svc.getRecentProfiles()[0].name, 'renamed')
    config.activeEnvironmentId = 'B'
    assert.equal(svc.resolveSavedRecent(p.id, 'A'), null)
    config.store.profiles = []
    assert.deepEqual(svc.getRecentProfiles(), [])
    svc.openNewTabForProfile = async () => { config.activeEnvironmentId = 'A' }
    config.store.recentProfileIds = []
    await svc.launchProfile(p)
    assert.deepEqual(config.store.recentProfileIds, [])
})

test('preflight tracks finalization, cancellation cleanup, and completed tasks', async () => {
    const { PlatformService, FileTransfer } = load('tabby-core/src/api/platform.ts', { rxjs: require('rxjs') })
    const platform = new PlatformService()
    class Task extends FileTransfer { getSize () { return 8 }; getName () { return 'sample' }; close () {} }
    const t = new Task()
    platform.registerFileTransfer(t)
    assert.deepEqual(platform.pendingTransferNames(), ['sample'])
    let finish
    const op = FileTransfer.during(t, 'sample', () => new Promise(r => { finish = r }))
    t.setCompleted(true); t.cancel()
    assert.deepEqual(platform.pendingTransferNames(), ['sample'])
    finish(); await op; assert.deepEqual(platform.pendingTransferNames(), [])
    await assert.rejects(FileTransfer.during({}, 'error', async () => { throw Error('fault') }))
    assert.deepEqual(platform.pendingTransferNames(), [])
})

test('upload receipts are local, encrypted, survive restart and do not modify archives', async () => {
    require.extensions['.ts'] = (mod, filename) => mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS },
    }).outputText, filename)
    const { receipts, recordOperation } = require('../src/backup/receipts.ts')
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'receipts-'))
    try {
        const file = path.join(dir, 'receipts'), pass = 'synthetic-passphrase-only', id = require('node:crypto').randomUUID()
        assert.equal((await receipts(file, pass)).upload, null)
        const saved = await recordOperation(file, pass, [id], [id], false)
        assert.equal(saved.upload, null)
        await recordOperation(file, pass, [id], [], true)
        const actual = await receipts(file, pass)
        assert(actual.upload); assert.equal(actual.writes[id], saved.writes[id]); assert(!fs.readFileSync(file).includes(id))
        await assert.rejects(receipts(file, pass + 'wrong'))
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
