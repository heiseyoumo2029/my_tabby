// CI only. Launch the packaged renderer on an isolated Windows runner, not the source tree.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, execFileSync } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const puppeteer = require('puppeteer-core')

async function main () {
    assert.equal(process.platform, 'win32')
    const exe = path.resolve(process.argv[2])
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tabby-startup-'))
    const isolated = process.argv.includes('--check-safe')
    if (isolated) { fs.writeFileSync(path.join(temp, 'config.yaml'), 'broken: [') }
    const child = spawn(exe, [...(isolated ? ['--safe-mode'] : []), '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + temp], {
        cwd: path.dirname(exe), env: { ...process.env, TABBY_CONFIG_DIRECTORY: temp, ELECTRON_ENABLE_LOGGING: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
    })
    let log = '', endpoint, exited = false, browser
    const capture = chunk => {
        log = (log + chunk.toString()).slice(-80000)
        endpoint ??= log.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)/)?.[1]
    }
    child.stdout.on('data', capture)
    child.stderr.on('data', capture)
    child.on('exit', () => { exited = true })
    try {
        for (let i = 0; !endpoint && !exited && i < 150; i++) { await delay(200) }
        assert.ok(endpoint, 'Electron did not expose its loopback DevTools endpoint')
        browser = await puppeteer.connect({ browserWSEndpoint: endpoint, defaultViewport: null, protocolTimeout: 15000 })
        const target = await browser.waitForTarget(t => t.type() === 'page' && /index\.html/i.test(t.url()), { timeout: 30000 })
        const page = await target.page()
        const cdp = await page.createCDPSession()
        cdp.on('Runtime.exceptionThrown', ({ exceptionDetails: e }) => console.error(e.exception?.description ?? e.text))
        cdp.on('Runtime.consoleAPICalled', e => {
            if (e.type === 'error') { console.error(...e.args.map(x => x.description ?? x.value)) }
        })
        await cdp.send('Runtime.enable')
        await page.waitForFunction(() => document.querySelector('app-root .tab-bar') || window.safeModeReason, { timeout: 60000 })
        const state = await page.evaluate(() => ({
            ready: !!document.querySelector('app-root .tab-bar') && !document.querySelector('.preload-logo'),
            isolated: !!window.isolatedSafeMode,
            safeMode: window.safeModeReason?.stack ?? String(window.safeModeReason ?? ''),
            plugins: (window.pluginModules ?? []).map(p => p.pluginName),
        }))
        console.log('Packaged renderer:', state)
        assert.equal(state.safeMode, '')
        assert.equal(state.isolated, isolated)
        if (isolated) {
            assert.equal(fs.readFileSync(path.join(temp, 'config.yaml'), 'utf8'), 'broken: [')
            console.log('Isolated startup bypassed malformed user data without changing it')
        }
        assert.ok(state.ready && ['core', 'terminal', 'ssh'].every(p => state.plugins.includes(p)), 'Missing shell UI or built-in plugins')
        if (process.argv.includes('--check-markdown')) {
            // Exercise the compiled component from the installed SSH plugin without a live host.
            const result = await page.evaluate(async () => {
                const ssh = window.pluginModules.find(p => p.pluginName === 'ssh')
                const Preview = ssh.ɵmod.declarations.find(c => c.ɵcmp?.selectors?.[0]?.[0] === 'sftp-preview')
                const preview = new Preview()
                const md = '# Ready\n\n**bold** ![image](https://invalid.test/image)'
                const chunks = [new TextEncoder().encode(md), new Uint8Array()]
                preview.item = { name: 'test.md', fullPath: '/test.md', size: md.length }
                preview.sftp = { open: async () => ({ read: async () => chunks.shift(), close: async () => {} }) }
                await preview.ngOnChanges()
                return { error: preview.error, html: preview.html }
            })
            assert.equal(result.error, '')
            assert.match(result.html, /<h1>Ready<\/h1>/)
            assert.match(result.html, /<strong>bold<\/strong>/)
            assert.doesNotMatch(result.html, /<img|invalid\.test/i)
            console.log('Packaged SSH Markdown preview passed')
            await page.evaluate(require('./check-sftp-navigation.cjs'))
            console.log('Packaged SFTP navigation, PDF rendering and cleanup, long preview and scrollable tmux menu passed')
            await page.evaluate(require('./check-ssh-workbench.cjs'))
            console.log('Packaged SSH workbench, task center and composer passed')
        }
    } catch (error) {
        console.error('Electron startup diagnostics:', log.slice(-20000))
        throw error
    } finally {
        browser?.disconnect()
        if (child.pid && !exited) { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) }
    }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
