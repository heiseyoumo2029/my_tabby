// Remote Chromium geometry/pointer regression. Uses the shipped Sass and divider logic, no SSH host.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
const sass = require('sass')
const puppeteer = require('puppeteer-core')
const base = 'tabby-ssh/src/components/'

async function main () {
    const browser = await puppeteer.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome',
        headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
    try {
        const page = await browser.newPage()
        await page.setContent('<ssh-tab class="workspace-split"><div class="terminal-toolbar-spacer"></div><div class="content"></div><ssh-workspace-divider tabindex="0"></ssh-workspace-divider><sftp-panel></sftp-panel></ssh-tab>')
        const style = sass.compile(base + 'sshTab.component.scss').css.replace(/:host/g, 'ssh-tab')
        await page.addStyleTag({ content: style + '\nssh-tab {position:relative;width:700px;height:400px}.terminal-toolbar-spacer{height:40px}' })
        const js = ts.transpileModule(fs.readFileSync(base + 'workspaceDivider.component.ts', 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, experimentalDecorators: true },
        }).outputText
        await page.addScriptTag({ content: `window.fixture = {};
            (function(exports, require) {${js}})(fixture, () => ({
                Component: opts => cls => { cls.bindings = opts.host }, Input: () => () => {}, Output: () => () => {},
                EventEmitter: class {},
            }))` })
        await page.evaluate(() => {
            const host = document.querySelector('ssh-tab'), bar = document.querySelector('ssh-workspace-divider')
            const divider = new fixture.WorkspaceDividerComponent()
            divider.shareChange.emit = p => {
                divider.share = p
                host.style.setProperty('--ssh-terminal-track', p + 'fr')
                host.style.setProperty('--ssh-files-track', (100 - p) + 'fr')
            }
            for (const [key, action] of Object.entries(fixture.WorkspaceDividerComponent.bindings)) {
                if (key.startsWith('(')) { bar.addEventListener(key.slice(1, -1), e => divider[action.split('(')[0]](e)) }
            }
            window.stacked = () => { host.classList.add('workspace-stacked'); divider.stacked = true; divider.shareChange.emit(50) }
            window.measure = () => {
                const term = host.querySelector('.content').getBoundingClientRect()
                const files = host.querySelector('sftp-panel').getBoundingClientRect()
                const b = bar.getBoundingClientRect()
                return { share: divider.share, left: term.left, top: term.top, width: term.width, height: term.height,
                    fileX: files.x, fileY: files.y, x: b.x + b.width / 2, y: b.y + b.height / 2 }
            }
        })
        for (const stacked of [false, true]) {
            if (stacked) { await page.evaluate(() => window.stacked()) }
            const m = await page.evaluate(() => window.measure())
            assert.equal(stacked ? m.fileY - (m.top + m.height) : m.fileX - (m.left + m.width), 8)
            assert.equal(m.share, 50)
            await page.evaluate(() => document.querySelector('ssh-tab').classList.add('terminal-zoom'))
            const zoom = await page.evaluate(() => window.measure())
            assert.equal(zoom.width, 700)
            assert.equal(zoom.height, 360)
            await page.evaluate(() => document.querySelector('ssh-tab').classList.remove('terminal-zoom'))
            assert.deepEqual(await page.evaluate(() => window.measure()), m)
            await page.mouse.move(m.x, m.y)
            await page.mouse.down()
            await page.mouse.move(m.x + (stacked ? 0 : 220), m.y + (stacked ? 110 : 0))
            await page.mouse.up()
            const moved = await page.evaluate(() => window.measure())
            assert.equal(moved.share, 80, 'drag captures the pointer outside the narrow separator and clamps')
            assert.ok(stacked ? moved.fileY > m.fileY : moved.fileX > m.fileX)
            await page.keyboard.press(stacked ? 'ArrowUp' : 'ArrowLeft')
            assert.equal((await page.evaluate(() => window.measure())).share, 75)
            const now = await page.evaluate(() => window.measure())
            await page.mouse.click(now.x, now.y, { clickCount: 2 })
            assert.equal((await page.evaluate(() => window.measure())).share, 50)
        }
        console.log('SSH workspace: two grid directions, real pointer capture, keyboard and equal split passed')
    } finally { await browser.close() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
