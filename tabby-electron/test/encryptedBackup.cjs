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
})
