const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const https = require('node:https')
const ts = require('typescript')
require.extensions['.ts'] = (mod, filename) => mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText, filename)
const { seal, unseal } = require('../src/backup/envelope.ts')
const { dav, endpoint, replaceCondition } = require('../src/backup/webdav.ts')
const { inspect, sshSnapshot, mergeSSH } = require('../src/backup/snapshot.ts')
const { writeNewPacket, readPacket } = require('../src/backup/files.ts')
const pass = 'only a synthetic test passphrase'
const keyId = '1'.repeat(64)
const secret = 'test-placeholder-not-a-real-private-key'
const hash = crypto.createHash('sha512').update(secret).digest('hex')
const fixture = () => ({ config: {
    version: 8,
    groups: [{ id: 'team', name: 'Team', defaults: { unrelated: true } }, { id: 'ops', parentGroupId: 'team', name: 'Ops' }],
    profiles: [{ id: 'ssh:alpha', name: 'test', type: 'ssh', group: 'ops', options: {
        host: 'dav-fixture.invalid', user: 'alice', password: 'fixture-password', privateKeys: ['vault://' + keyId],
    } }, { id: 'local:b', name: 'b', type: 'local', options: {} }],
}, secrets: [
    { type: 'file', key: { id: keyId, description: 'test fixture' }, value: Buffer.from(secret).toString('base64') },
    { type: 'ssh:password', key: { host: 'dav-fixture.invalid', user: 'alice', port: 22 }, value: 'fixture-password' },
    { type: 'ssh:key-passphrase', key: { hash }, value: 'fixture-key-pass' },
    { type: 'unrelated', key: {}, value: 'not-portable' },
] })
const effective = p => p

test('authenticated encryption and exclusive file round trip', async () => {
    const snapshot = { scope: 'full', ...fixture() }
    snapshot.config.ssh = { projects: [{ name: 'workspace', geometry: [{ orientation:'h', ratios:[.3,.7], children:[0,1] }],
        focused:1, entries:[{ profile:'ssh:alpha', docs:[{path:'/demo.md',scroll:12}], watches:[{id:'1:$0:@0:%0:2',remark:'build'}] },
            {profile:'ssh:alpha',folder:'/src'}] }], tmuxAppearance: { theme: 'clear', labels: 'directory', position: 'top', processColors: true } }
    const a = await seal(snapshot, pass)
    assert.notDeepEqual(a, await seal(snapshot, pass))
    for (const term of ['dav-fixture.invalid', 'fixture-password', secret, pass]) { assert(!a.includes(term)) }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabbyenc-'))
    try {
        const file = path.join(dir, 'snapshot.tabbyenc')
        await writeNewPacket(file, a)
        await assert.rejects(writeNewPacket(file, a))
        assert.deepEqual(inspect(await unseal(await readPacket(file), pass), 'full'), snapshot)
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
    await assert.rejects(unseal(a, pass + 'wrong'))
    await assert.rejects(unseal(a.subarray(1), pass))
    await assert.rejects(unseal(Buffer.from(JSON.stringify(snapshot)), pass))
    for (const offset of [8, 10, 28, 40, a.length - 1]) {
        const b = Buffer.from(a); b[offset] ^= 1
        await assert.rejects(unseal(b, pass))
    }
})

test('SSH projection, opt-in credentials, local preservation and scope separation', () => {
    const full = fixture()
    const minimal = inspect(sshSnapshot(full, false, effective), 'ssh')
    assert.equal(minimal.secrets.length, 0)
    assert(!JSON.stringify(minimal).includes('fixture-password'))
    const ssh = inspect(sshSnapshot(full, true, effective), 'ssh')
    assert.equal(ssh.secrets.length, 3)
    assert.equal(ssh.config.profiles.length, 1)
    assert.equal(ssh.config.groups.length, 2)
    assert(!JSON.stringify(ssh).includes('unrelated'))
    const base = { config: { version: 8, profiles: [full.config.profiles[1]] }, secrets: [] }
    const merged = mergeSSH(base, ssh, effective)
    assert.deepEqual(mergeSSH(merged, ssh, effective), merged)
    assert.equal(merged.config.profiles.length, 2)
    assert.equal(merged.secrets.length, 3)
    assert.throws(() => inspect(ssh, 'full'))
    const hostile = structuredClone(ssh)
    hostile.config.profiles[0].options.proxyCommand = 'not allowed'
    assert.throws(() => inspect(hostile, 'ssh'))
    delete hostile.config.profiles[0].options.proxyCommand
    hostile.config.profiles[0].options.host = 'changed.invalid'
    assert.throws(() => mergeSSH(merged, hostile, effective))
    assert.deepEqual(base.config.profiles, [full.config.profiles[1]])
    assert.throws(() => inspect({ ...ssh, config: { ...ssh.config, configSync: {} } }, 'ssh'))
    assert.throws(() => inspect({ ...ssh, bad: JSON.parse('{"__proto__":{}}') }, 'ssh'))
    full.config.groups[0].parentGroupId = 'ops'
    assert.throws(() => sshSnapshot(full, true, effective))
})

test('HTTPS WebDAV fixture: conditional PUT, GET, TLS, redirects and credential isolation', async () => {
    for (const u of ['http://example.org/a', 'https://u:p@example.org/a', 'https://example.org/a?t=secret', 'https://example.org/']) {
        assert.throws(() => endpoint(u))
    }
    assert.throws(() => replaceCondition({ etag: 'W/"1"' }))
    let saved, redirects = 0
    const server = https.createServer({ key: fs.readFileSync(process.env.DAV_TEST_KEY), cert: fs.readFileSync(process.env.DAV_TEST_CERT) }, (req, res) => {
        if (req.url === '/redirect') { res.writeHead(307, { location: '/trap' }); return res.end() }
        if (req.url === '/trap') { redirects++; return res.end() }
        assert.equal(req.headers.authorization, 'Basic ' + Buffer.from('user:app-password').toString('base64'))
        if (req.method === 'PUT') {
            if (saved && req.headers['if-match'] !== '"version"') { res.writeHead(412); return res.end() }
            if (!saved) { assert.equal(req.headers['if-none-match'], '*') }
            const chunks = []
            req.on('data', x => chunks.push(x))
            req.on('end', () => { saved = Buffer.concat(chunks); res.writeHead(201); res.end() })
        } else { res.writeHead(saved ? 200 : 404, { etag: '"version"' }); res.end(saved) }
    })
    await new Promise(r => server.listen(0, '127.0.0.1', r))
    const url = 'https://127.0.0.1:' + server.address().port
    const args = ['user', 'app-password', new AbortController().signal]
    try {
        const a = await seal({ scope: 'full', ...fixture() }, pass)
        const missing = await dav(url + '/a', ...args)
        assert.equal(missing, null)
        await dav(url + '/a', ...args, { data: a, condition: replaceCondition(missing) })
        const got = await dav(url + '/a', ...args)
        assert.deepEqual(await unseal(got.data, pass), { scope: 'full', ...fixture() })
        await assert.rejects(dav(url + '/a', ...args, { data: a, condition: replaceCondition(null) }))
        await dav(url + '/a', ...args, { data: a, condition: replaceCondition(got) })
        await assert.rejects(dav(url + '/redirect', ...args))
        await assert.rejects(dav(url.replace('127.0.0.1', 'localhost') + '/a', ...args))
        const { newEntry, packLibrary, openLibrary } = require('../src/backup/library.ts')
        const { maxLibraryPacket } = require('../src/backup/envelope.ts')
        const library = { version: 1, entries: [newEntry('test', { ...fixture(), scope: 'full' }, 'synthetic')] }
        const packet = await packLibrary(library, pass)
        await dav(url + '/a', ...args, { data: packet, condition: replaceCondition(got) }, maxLibraryPacket)
        const copy = await dav(url + '/a', ...args, undefined, maxLibraryPacket)
        assert.deepEqual(await openLibrary(copy.data, pass), library)
        assert.equal(redirects, 0)
    } finally { await new Promise(r => server.close(r)) }
})

test('actual ConfigService restore re-encrypts under destination Vault; errors leave live state untouched', async () => {
    // Load the production config/Vault code; stub only UI/DI, storage IO and presentation.
    const rx = require('rxjs')
    const yaml = require('js-yaml')
    const ng = { Injectable: () => () => {}, Inject: () => () => {} }
    function service(file, deps) {
        const js = ts.transpileModule(fs.readFileSync('tabby-core/src/' + file + '.ts', 'utf8'), {
            compilerOptions: { experimentalDecorators: true, esModuleInterop: true, target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS },
        }).outputText
        const e = {}
        Function('exports', 'require', js)(e, name => { assert(Object.hasOwn(deps, name), name); return deps[name] })
        return e
    }
    const utils = service('utils', { os: require('os'), '@biesbjerg/ngx-translate-extract-marker': { marker: x => x } })
    const { VaultService } = service('services/vault.service', {
        '@angular/core': ng, crypto, util: require('util'), rxjs: rx, '../utils': utils,
        '../api/fileProvider': { FileProvider: class {} }, '../components/unlockVaultModal.component': {},
    })
    const { ConfigService } = service('services/config.service', {
        'clone-deep': structuredClone, 'deep-equal': require('util').isDeepStrictEqual, uuid: {}, 'js-yaml': yaml, rxjs: rx,
        '@angular/core': ng, '../api/configProvider': {}, '../utils': utils, deepmerge: (a, b) => ({ ...a, ...b }),
    })
    const vault = new VaultService({ run: fn => fn() }, {}, {})
    vault.getPassphrase = async () => 'different destination vault pass'
    const original = await vault.encrypt({ config: { version: 8 }, secrets: [] })
    let disk = yaml.dump({ encrypted: true, vault: original, configSync: { token: 'local-only' } })
    let refuse = false
    const config = new ConfigService({ configChangeBroadcast$: rx.NEVER }, {
        loadConfig: async () => disk,
        saveConfig: async data => { if (refuse) { throw Error('fault') }; disk = data },
    }, vault, {}, [{ platformDefaults: {}, defaults: { encrypted: false, vault: null, configSync: { auto: false, token: null }, profiles: [] } }])
    await rx.lastValueFrom(config.ready$)
    const system = require('../src/backup/system.ts')
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'system-env-'))
    const originalPass = 'separate synthetic system password'
    const originalFile = path.join(folder, 'system.yaml'), copyFile = path.join(folder, 'local.yaml')
    const rollback = path.join(folder, 'before.tabbyenc')
    try {
        const src = fixture()
        src.config.managedEnvironmentId = crypto.randomUUID()
        src.config.managedTabRecovery = 'private runtime state'
        const raw = yaml.dump({ encrypted: true, configSync: { token: 'keep-at-source' },
            vault: await vault.encryptExternal(src, originalPass) })
        fs.writeFileSync(originalFile, raw)
        await system.offerSystemCopy(originalFile, copyFile, async () => true)
        const copy = fs.readFileSync(copyFile, 'utf8')
        assert(!copy.includes('keep-at-source') && !copy.includes('fixture-password'))
        assert.equal(yaml.load(copy).localSystemCopy, true)
        await system.offerSystemCopy(originalFile, copyFile, async () => assert.fail('must preserve existing portable data'))
        assert.equal(fs.readFileSync(originalFile, 'utf8'), raw)
        await assert.rejects(system.readSystem(originalFile, config, 'wrong'), /Vault/)
        const previous = await system.readSystem(originalFile, config, originalPass)
        assert.deepEqual(previous.snapshot, { ...fixture(), scope: 'full' })
        const next = { config: { version: 8, hotkeys: { sample: 'local-only' } }, secrets: [], scope: 'full' }
        const replace = (dest, guard = () => {}) => system.replaceSystem(originalFile, previous, next, config, originalPass, '', pass, dest, guard)
        await assert.rejects(replace(copyFile))
        assert.equal(fs.readFileSync(originalFile, 'utf8'), raw)
        fs.appendFileSync(originalFile, '\n# changed')
        await assert.rejects(replace(path.join(folder, 'conflict.tabbyenc')))
        assert.match(fs.readFileSync(originalFile, 'utf8'), /# changed/)
        fs.writeFileSync(originalFile, raw)
        await replace(rollback)
        assert.deepEqual(await unseal(await readPacket(rollback), pass), previous.snapshot)
        assert.deepEqual((await system.readSystem(originalFile, config, originalPass)).snapshot, next)
        assert(!fs.readFileSync(originalFile, 'utf8').includes('local-only'))
        assert.equal(yaml.load(fs.readFileSync(originalFile, 'utf8')).configSync.token, 'keep-at-source')
        assert.equal(vault.store.contents, original.contents)
        fs.writeFileSync(originalFile, yaml.dump({ version: 8, profiles: fixture().config.profiles }))
        const plain = await system.readSystem(originalFile, config, '')
        assert.equal(plain.snapshot.config.profiles.length, 2)
        await assert.rejects(system.replaceSystem(originalFile, plain, next, config, '', '', pass, rollback, () => {}))
        await system.offerSystemCopy(originalFile, path.join(folder, 'blank.yaml'), async () => false)
        assert(!fs.existsSync(path.join(folder, 'blank.yaml')), 'return to the picker without persisting a blank profile')
        await system.createBlankPortableConfig(path.join(folder, 'blank.yaml'))
        assert.deepEqual(yaml.load(fs.readFileSync(path.join(folder, 'blank.yaml'), 'utf8')), { version: 8 })
        await assert.rejects(system.createBlankPortableConfig(originalFile))
        const working = path.join(folder, 'environment-working.yaml')
        assert.deepEqual(system.installedSources(originalFile, fs.existsSync), [originalFile])
        const nested = path.join(folder, 'my_tabby', 'environment-working.yaml')
        fs.mkdirSync(path.dirname(nested))
        fs.writeFileSync(nested, 'version: 8\n')
        assert.deepEqual(system.installedSources(originalFile, fs.existsSync), [nested, originalFile])
        fs.writeFileSync(working, yaml.dump({ ...fixture().config, recentProfileIds: ['ssh:alpha'], configSync: { auto: true } }))
        assert.deepEqual(system.installedSources(originalFile, fs.existsSync), [working, originalFile])
        const restored = path.join(folder, 'restored.yaml')
        await system.offerSystemCopy(working, restored, async () => true)
        const saved = yaml.load(fs.readFileSync(restored, 'utf8'))
        assert.deepEqual(saved.recentProfileIds, ['ssh:alpha'])
        assert.deepEqual(saved.groups, fixture().config.groups)
        assert.equal(saved.configSync, undefined)
        fs.writeFileSync(working, 'unrelated: true\n')
        await assert.rejects(system.offerSystemCopy(working, path.join(folder, 'reject.yaml'), async () => true))
        assert(!fs.existsSync(path.join(folder, 'reject.yaml')))
    } finally { fs.rmSync(folder, { recursive: true, force: true }) }
    const before = disk
    await config.withEncryptedSnapshot(async current => {
        assert(!('configSync' in current.config))
        assert(!('vault' in current.config))
    })
    assert.equal(disk, before)
    config.store.encrypted = false
    await assert.rejects(config.withEncryptedSnapshot(async () => { assert.fail('cannot enter') }), /Encrypted local/)
    config.store.encrypted = true
    refuse = true
    await assert.rejects(config.withEncryptedSnapshot(async () => fixture()), /fault/)
    assert.equal(disk, before); assert.equal(config.store.profiles.length, 0)
    refuse = false
    await config.withEncryptedSnapshot(async () => fixture())
    assert(!disk.includes('dav-fixture.invalid'))
    assert(!disk.includes('fixture-password'))
    assert.deepEqual((await vault.decrypt(yaml.load(disk).vault)), fixture())
    await config.load()
    assert.equal(config.store.profiles[0].options.password, 'fixture-password')
    assert.equal(config.store.configSync.token, 'local-only')
    const first = crypto.randomUUID(), second = crypto.randomUUID()
    await config.withEncryptedSnapshot(async v => v, { expected: null, next: first })
    vault.isOpen = () => true
    const recovery = '[{"test":"work-runtime-only"}]'
    await config.saveManagedTabRecovery(first, recovery)
    await config.save()
    assert.equal(await config.compareSavedEnvironment(first, fixture(), true), 'same')
    assert.equal(await config.compareSavedEnvironment(first, { config: {}, secrets: [] }, true), 'different')
    assert(!disk.includes('work-runtime-only'))
    assert(!disk.includes(first))
    await config.load()
    assert.equal(config.activeEnvironmentId, first)
    assert(!config.readRaw().includes(first))
    assert.equal(config.getManagedTabRecovery(), recovery)
    assert(!config.readRaw().includes('work-runtime-only'))
    await config.withEncryptedSnapshot(async v => {
        assert(!('managedEnvironmentId' in v.config))
        assert(!('managedTabRecovery' in v.config))
        // Even a caller supplying its own value cannot rebind the live config.
        return { ...v, config: { ...v.config, managedEnvironmentId: second } }
    })
    assert.equal(config.activeEnvironmentId, first)
    await assert.rejects(config.withEncryptedSnapshot(async v => v, { expected: null, next: second }))
    refuse = true
    await assert.rejects(config.withEncryptedSnapshot(async v => v, { expected: first, next: second }))
    refuse = false
    assert.equal(config.activeEnvironmentId, first)
    await config.load()
    assert.equal(config.activeEnvironmentId, first)
    await config.withEncryptedSnapshot(async v => v, { expected: first, next: second })
    await config.load()
    assert.equal(config.activeEnvironmentId, second)
    assert.equal(config.getManagedTabRecovery(), null)
    await config.saveManagedTabRecovery(first, recovery)
    assert.equal(config.getManagedTabRecovery(), null)
    await config.withEncryptedSnapshot(async v => v, { expected: second, next: null })
    assert.equal(config.activeEnvironmentId, null)
    await config.withEncryptedSnapshot(async () => fixture(), { expected: null, next: null, systemCopy: true })
    await config.save(); await config.load()
    assert.equal(config.isSystemCopy, true)
    await config.withEncryptedSnapshot(async v => {
        assert(!('localSystemCopy' in v.config))
        return v
    }, { expected: null, next: first })
    await config.load()
    assert.equal(config.activeEnvironmentId, first)
    assert.equal(config.isSystemCopy, false)
})

test('named configuration library travels between independent vaults without flattening plugin settings or credentials', async () => {
    const { openLibrary, packLibrary, newEntry, mergeLibraries, named, validateLibrary } = require('../src/backup/library.ts')
    const full = { ...fixture(), scope: 'full' }
    full.config.appearance = { theme: 'portable-test-theme' }
    full.config.hotkeys = { 'user-command': ['Ctrl-9'] }
    full.config['third-party-plugin'] = { nested: { list: [true, 'keep me'] } }
    const a = newEntry('工作环境', full, 'win32 / fixture')
    const b = newEntry('SSH 子集', sshSnapshot(full, true, effective), '从独立快照导入')
    const lib = { version: 1, entries: [a, b] }
    const data = await packLibrary(lib, pass)
    assert(!data.includes('工作环境')); assert(!data.includes('fixture-password'))
    assert.deepEqual(await openLibrary(data, pass), lib)
    await assert.rejects(openLibrary(data, pass + 'wrong'))
    const damaged = Buffer.from(data); damaged[damaged.length - 1] ^= 1
    await assert.rejects(openLibrary(damaged, pass))
    await assert.rejects(unseal(data, pass))
    await assert.rejects(openLibrary(await seal(full, pass), pass))
    assert.throws(() => validateLibrary({ ...lib, version: 2 }))
    assert.throws(() => validateLibrary({ version: 1, entries: [a, a] }))
    assert.throws(() => named('\n '))
    const local = { version: 1, entries: [newEntry('原有', full, 'linux / fixture')] }
    const merged = mergeLibraries(local, await openLibrary(data, pass))
    assert.equal(local.entries.length, 1); assert.equal(merged.entries.length, 3)
    assert.deepEqual(mergeLibraries(merged, lib), merged)
    assert.throws(() => mergeLibraries(merged, { version: 1, entries: [{ ...a, name: 'changed' }] }))
    const newPass = 'independent destination library pass'
    const migrated = await packLibrary(merged, newPass)
    const restored = (await openLibrary(migrated, newPass)).entries[1].snapshot
    assert.deepEqual(inspect(await unseal(await seal(restored, newPass), newPass), 'full'), full)
    await assert.rejects(openLibrary(migrated, pass))
})

test('library persistence is exclusive, atomic across competing writers, and independent of config.yaml', async () => {
    const { commitLibrary, readLocalLibrary, packLibrary } = require('../src/backup/library.ts')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabby-lib-'))
    try {
        const cfg = path.join(dir, 'config.yaml')
        fs.writeFileSync(cfg, 'unchanged')
        const file = path.join(dir, 'environments.tabbylib')
        const empty = { version: 1, entries: [] }
        const old = await packLibrary(empty, pass)
        assert.equal(await readLocalLibrary(file), null)
        await commitLibrary(file, null, old)
        await assert.rejects(commitLibrary(file, null, old))
        const [first, second] = await Promise.all([packLibrary(empty, pass), packLibrary(empty, pass)])
        const results = await Promise.allSettled([commitLibrary(file, old, first), commitLibrary(file, old, second)])
        assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
        await assert.rejects(commitLibrary(file, old, old))
        const final = await readLocalLibrary(file)
        assert(final.equals(first) || final.equals(second))
        const copy = path.join(dir, 'new.tabbylib')
        await writeNewPacket(copy, final, '.tabbylib')
        await assert.rejects(writeNewPacket(copy, old, '.tabbylib'))
        assert.deepEqual(await readPacket(copy), final)
        assert.deepEqual(fs.readdirSync(dir).sort(), ['config.yaml', 'environments.tabbylib', 'new.tabbylib'])
        assert.equal(fs.readFileSync(cfg, 'utf8'), 'unchanged')
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('library UI tracks Work/Personal, newest edits, restart, rollback, safe switch and detach', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'library-ui-'))
    const js = ts.transpileModule(fs.readFileSync('tabby-electron/src/backup/library.component.ts', 'utf8'), {
        compilerOptions: { experimentalDecorators: true, target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS },
    }).outputText
    const defs = {}
    Function('exports', 'require', js)(defs, name => {
        if (name === '@angular/core') { return { Component: () => () => {}, Injectable: () => () => {} } }
        if (name === 'tabby-settings') { return { SettingsTabProvider: class {}, SettingsTabComponent: class {} } }
        if (name.startsWith('./')) { return require('../src/backup/' + name.slice(2) + '.ts') }
        return require(name)
    })
    let current = fixture(), change = false
    let restartCount = 0, refuseConfig = false
    const app = { tabs: [] }
    global.window = { localStorage: {} }
    const pending = []
    fs.writeFileSync(path.join(folder, 'config.yaml'), 'synthetic')
    const cfg = { changed$: require('rxjs').NEVER, compareSavedEnvironment: async () => 'different', activeEnvironmentId: null, store: { encrypted: true, vault: {} }, withEncryptedSnapshot: async (fn, binding) => {
        if (binding) { assert.equal(cfg.activeEnvironmentId, binding.expected) }
        const next = await fn(structuredClone(current))
        if (next) {
            binding?.beforeCommit?.()
            if (refuseConfig) { throw Error('fault') }
            current = next; change = true
            if (binding) { cfg.activeEnvironmentId = binding.next }
        }
    } }
    const file = path.join(folder, 'rollback.tabbyenc')
    let cancelBackup = true
    const electron = {
        BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, getParentWindow: () => null }] },
        dialog: { showMessageBox: async () => ({ response: 1 }),
            showSaveDialog: async () => ({ canceled: cancelBackup, filePath: file }) },
    }
    const create = () => new defs.LibrarySettingsComponent(cfg, { pendingTransferNames: () => pending, getConfigPath: () => path.join(folder, 'config.yaml'), getSystemConfigPath: () => path.join(folder, 'config.yaml'), getAppVersion: () => 'test' }, {}, electron, app, { relaunch: () => { restartCount++ } })
    let ui = create()
    try {
        ui.pass = ui.repeat = pass; await ui.run('create')
        const nestedUI = create()
        nestedUI.platform.getConfigPath = () => path.join(folder, 'my_tabby', 'environment-working.yaml')
        assert.equal(nestedUI.libraryPath, ui.libraryPath)
        nestedUI.ngOnDestroy()
        const old = path.join(folder, 'old.yaml')
        fs.writeFileSync(old, 'version: 8\n')
        cfg.readSystemSnapshot = async () => fixture()
        electron.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [old] })
        await ui.run('import-config')
        assert.equal(ui.rows.length, 1, ui.status)
        assert.equal(ui.rows[0].profiles, 2)
        assert.equal(ui.rows[0].ssh, 1)
        assert.equal(ui.rows[0].vaultKeys, 1)
        assert.equal(restartCount, 0); assert.equal(change, false)
        assert.equal(fs.readFileSync(old, 'utf8'), 'version: 8\n')
        assert.equal(fs.readFileSync(ui.currentPath, 'utf8'), 'synthetic')
        await ui.run('delete', ui.rows[0].id)
        ui.name = 'Office'; await ui.run('capture')
        assert.equal(ui.rows.length, 1, ui.status)
        const id = ui.rows[0].id
        ui.ngOnDestroy(); ui = create(); ui.pass = pass; await ui.run('unlock')
        assert.equal(ui.rows[0].id, id)
        ui.name = 'Work'; await ui.run('rename', id)
        assert.equal(ui.rows[0].name, 'Work')
        current = { config: { version: 8, profiles: [] }, secrets: [] }
        const baseline = structuredClone(current)
        await ui.run('apply', id)
        assert.equal(change, false); assert.deepEqual(current, baseline)
        cancelBackup = false
        await ui.run('apply', id)
        assert.equal(change, true, ui.status); assert.deepEqual(current, fixture())
        assert.deepEqual(await unseal(await readPacket(file), pass), { ...baseline, scope: 'full' })
        await ui.run('delete', id); assert.equal(ui.rows.length, 0)
        ui.name = 'Work'; await ui.run('clone')
        const work = cfg.activeEnvironmentId
        assert(work, ui.status)
        assert.equal(ui.activeName, 'Work')
        current.config.hotkeys = { shortcut: 'work-only' }
        current.secrets[0].value = 'work-vault-change'
        const modifiedWork = structuredClone(current)
        pending.push('fixture.transfer')
        ui.name = 'Personal'; await ui.run('blank')
        assert.equal(cfg.activeEnvironmentId, work); assert.equal(restartCount, 0)
        assert.match(ui.checklist, /fixture.transfer/); assert.equal(ui.offerTransfers, true)
        pending.pop()
        app.tabs.push({ title: 'fixture tab' })
        ui.name = 'Personal'; await ui.run('blank')
        assert.equal(cfg.activeEnvironmentId, work); assert.equal(restartCount, 0)
        assert.match(ui.checklist, /fixture tab/)
        app.tabs.pop()
        await ui.run('blank')
        const personal = cfg.activeEnvironmentId
        assert(personal && personal !== work, ui.status)
        assert.equal(restartCount, 1)
        assert.deepEqual(current, { config: { version: 8 }, secrets: [] })
        current.config.hotkeys = { shortcut: 'personal-only' }
        // Simulate closing and re-opening the settings, without an unlocked library.
        ui.ngOnDestroy(); ui = create(); ui.pass = pass; await ui.run('unlock')
        assert.equal(ui.activeName, 'Personal')
        await ui.run('delete', personal)
        assert(ui.rows.some(r => r.id === personal))
        refuseConfig = true; await ui.run('switch', work); refuseConfig = false
        assert.equal(cfg.activeEnvironmentId, personal); assert.equal(restartCount, 1)
        await ui.run('switch', work)
        assert.equal(ui.owner, work, ui.status); assert.deepEqual(current, modifiedWork)
        // Exporting the active entry must include edits even without a switch.
        current.config.hotkeys.shortcut = 'just-edited'
        fs.unlinkSync(file)
        await ui.run('export-one', work)
        assert.equal((await unseal(await readPacket(file), pass)).config.hotkeys.shortcut, 'just-edited')
        await ui.run('switch', personal)
        assert.equal(current.config.hotkeys.shortcut, 'personal-only')
        await ui.run('detach'); assert.equal(ui.owner, null); assert.equal(current.config.hotkeys.shortcut, 'personal-only')
        await ui.run('switch', work)
        assert(ui.rows.some(r => r.name.startsWith('切换前的本机环境')))
        ui.lock(); assert.equal(ui.opened, false)
    } finally { ui.ngOnDestroy(); fs.rmSync(folder, { recursive: true, force: true }) }
})
