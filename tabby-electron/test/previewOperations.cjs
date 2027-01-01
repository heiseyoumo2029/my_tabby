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
    const legacy = JSON.stringify([p, p, { id: 'deleted' }, { options: p.options }])
    config.store.profiles = [{ id: p.id, name: 'new settings' }]
    assert.equal(await svc.restoreLegacyRecentIds(legacy), 0, 'no cross-environment import')
    config.activeEnvironmentId = null
    assert.equal(await svc.restoreLegacyRecentIds('invalid'), 0)
    assert.equal(await svc.restoreLegacyRecentIds(legacy), 1)
    assert.deepEqual(config.store.recentProfileIds, [p.id])
    assert.deepEqual(svc.getRecentProfiles(), config.store.profiles)
    assert.equal(await svc.restoreLegacyRecentIds(legacy), 0)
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

test('transfer history records outcomes only after finalization, bounds entries and stores no retry handles', async () => {
    const { PlatformService, FileTransfer } = load('tabby-core/src/api/platform.ts', { rxjs:require('rxjs') })
    const platform = new PlatformService()
    class Job extends FileTransfer {
        getName () { return '/secret/folder/report.txt' }
        getSize () { return 1 }
        close () {}
    }
    const t = new Job()
    platform.registerFileTransfer(t)
    await FileTransfer.during(t,'paused',async()=>{})
    assert.equal(FileTransfer.history.length,0)
    await assert.rejects(FileTransfer.during(t,'rename',async()=>{t.increaseProgress(1);throw Error('private failure')}))
    assert.equal(FileTransfer.history[0].status,'失败')
    await FileTransfer.during(t,'resume',async()=>{})
    assert.equal(FileTransfer.history[0].status,'完成')
    const cancelled = new Job()
    platform.registerFileTransfer(cancelled)
    await FileTransfer.during(cancelled,'cancel',async()=>cancelled.cancel())
    assert.equal(FileTransfer.history[0].status,'取消')
    assert.equal(FileTransfer.history.length,3)
    assert(!JSON.stringify(FileTransfer.history).includes('secret'))
    for (let n=0;n<105;n++) { const job=new Job(); platform.registerFileTransfer(job); job.fail() }
    assert.equal(FileTransfer.history.length,100)
    assert.equal(FileTransfer.history[0].name,'report.txt')
    assert.equal(FileTransfer.history[0].status,'失败')
})

test('batch retry excludes paused, removed and already retried jobs and limits concurrent resumes', async () => {
    const decorator=()=>()=>{}
    const { TransfersMenuComponent } = load('tabby-core/src/components/transfersMenu.component.ts', {
        '@angular/core':{ Component:decorator,Input:decorator,Output:decorator,HostBinding:decorator,EventEmitter:class{} },
    })
    let concurrent=0,peak=0
    const hits=[]
    const jobs=Array.from({length:8},(_,i)=>({getName:()=>String(i),attemptNumber:1,canRetry:()=>i!==0,retry:async()=>{
        peak=Math.max(peak,++concurrent);hits.push(i);await new Promise(resolve=>setImmediate(resolve));concurrent--
    }}))
    const menu=new TransfersMenuComponent({}, {showMessageBox:async()=>{
        jobs[1].attemptNumber++
        menu.transfers=jobs.slice(1).filter(t=>t!==jobs[2])
        return {response:1}
    }},{})
    menu.transfers=jobs
    await menu.retryFailed()
    assert.deepEqual(hits,[3,4,5,6,7])
    assert.equal(peak,2)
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

test('tab highlight survives recovery without changing the profile color, invalid overrides are rejected', async () => {
    const ng = Object.fromEntries(['Injectable', 'Inject', 'Optional', 'Input', 'HostListener', 'HostBinding', 'Component'].map(k => [k, () => () => {}]))
    const { TabRecoveryService } = load('tabby-core/src/services/tabRecovery.service.ts', { '@angular/core': ng })
    const { TabHeaderComponent } = load('tabby-core/src/components/tabHeader.component.ts', {
        '@angular/core': ng, './base.component': { BaseComponent: class {} },
    })
    const header = Object.create(TabHeaderComponent.prototype)
    header.config = { store: { appearance: { tabHighlightColor: '#123456' } } }
    const provider = { applicableTo: () => true, recover: () => ({ inputs: {} }) }
    const recovery = new TabRecoveryService([provider], { enabledServices: items => items }, { create: () => console })
    const tab = { title: 'A', tabHighlight: 'default', color: '#ff0000', getRecoveryToken: async () => ({ type: 'test' }) }
    const token = await recovery.getFullRecoveryToken(tab)
    header.tab = (await recovery.recoverTab(token)).inputs
    assert.equal(header.highlightColor, '#123456')
    assert.equal(header.highlightInk, '#ffffff')
    assert.equal(header.tab.color, '#ff0000')
    header.config.store.appearance.tabHighlightColor = '#ffffff'
    assert.equal(header.highlightInk, '#000000')
    header.tab = (await recovery.recoverTab({ ...token, tabHighlight: '#00ff00' })).inputs
    assert.equal(header.highlightColor, '#00ff00')
    header.tab = (await recovery.recoverTab({ ...token, tabHighlight: 'url(whatever)' })).inputs
    assert.equal(header.highlightColor, null)
})

test('installed configuration switches to a separate working file, even after restarting', async () => {
    const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'system-working-'))
    const system = path.join(folder, 'config.yaml')
    const env = { TABBY_CONFIG_DIRECTORY: folder, TABBY_SYSTEM_CONFIG_PATH: system }
    const code = ts.transpileModule(fs.readFileSync('app/lib/config.ts', 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS },
    }).outputText
    function start () {
        const out = {}
        Function('process', 'exports', 'require', code)({ env }, out, name => name === 'atomically' ? { writeFile: fs.promises.writeFile } : require(name))
        return out
    }
    try {
        fs.writeFileSync(system, 'version: 8\noriginal: true\n')
        const first = start()
        assert.equal(first.loadConfig().original, true)
        await first.saveConfig('encrypted: true\nvault: {}\n', true)
        assert.equal(first.configPath, path.join(folder, 'my_tabby', 'environment-working.yaml'))
        await first.saveConfig('encrypted: true\nvault: {}\nupdated: true\n')
        assert.equal(start().loadConfig().updated, true)
        fs.writeFileSync(first.configPath, 'invalid: [')
        assert.throws(() => start().loadConfig())
        await start().restoreConfigBackup()
        assert.equal(start().loadConfig().updated, true)
        assert.ok(fs.readdirSync(path.dirname(first.configPath)).some(f => f.includes('.damaged-')))
        await assert.rejects(start().restoreConfigBackup(), /changed/)
        const legacy = path.join(folder, 'environment-working.yaml')
        fs.writeFileSync(legacy, 'legacy: true\n')
        assert.equal(start().loadConfig().legacy, true)
        const portable = path.join(folder, 'data')
        fs.mkdirSync(portable)
        env.TABBY_CONFIG_DIRECTORY = portable
        const independent = start()
        await independent.saveConfig('portable: true\n', true)
        assert.equal(independent.configPath, path.join(portable, 'config.yaml'))
        assert.equal(start().loadConfig().portable, true)
        assert.equal(fs.readFileSync(system, 'utf8'), 'version: 8\noriginal: true\n')
    } finally { fs.rmSync(folder, { recursive: true, force: true }) }
})
