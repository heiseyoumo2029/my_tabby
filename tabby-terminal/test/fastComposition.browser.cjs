// Remote CI: Chromium + the same xterm release and key policy as Tabby.
// This exercises overlapping DOM events, not a real OS candidate dictionary.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
const puppeteer = require('puppeteer-core')

async function main () {
    const browser = await puppeteer.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome',
        headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
    try {
        const page = await browser.newPage()
        await page.setContent('<main id="term" style="height:400px;width:800px"></main>')
        await page.addScriptTag({ path: require.resolve('@xterm/xterm') })
        const policy = ts.transpileModule(fs.readFileSync('tabby-terminal/src/frontends/compositionKeys.ts', 'utf8'),
            { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
        await page.addScriptTag({ content: 'window.policy = {}; (function(exports){' + policy + '})(window.policy)' })
        await page.evaluate(() => {
            const host = document.getElementById('term')
            const term = new Terminal()
            term.open(host)
            const field = term.textarea
            policy.trackComposition(host, field)
            term.attachCustomKeyEventHandler(event => policy.compositionKeyDecision(event, !!field.dataset.tabbyComposing) ??
                (event.type !== 'keydown' || !policy.deferLetterToKeypress(event)))
            window.output = ''
            term.onData(chunk => { window.output += chunk })
            term.focus()
            window.fastWord = async (letters, result) => {
                const prefix = field.value
                field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
                let preedit = ''
                for (const key of letters) {
                    preedit += key
                    field.value = prefix + preedit
                    field.dispatchEvent(new CompositionEvent('compositionupdate', { data: preedit, bubbles: true }))
                    // Some IMEs do not set isComposing on every adjacent event.
                    field.dispatchEvent(new KeyboardEvent('keypress', { key, charCode: key.charCodeAt(0), bubbles: true }))
                    field.dispatchEvent(new InputEvent('input', { data: key, inputType: 'insertText', bubbles: true }))
                }
                if (window.output.endsWith(letters)) throw new Error('Preedit reached terminal')
                field.value = prefix + result
                field.dispatchEvent(new CompositionEvent('compositionend', { data: result, bubbles: true }))
                await new Promise(resolve => setTimeout(resolve, 0))
            }
        })
        await page.evaluate(async () => {
            for (let i = 0; i < 10; i++) {
                await window.fastWord('he', '和')
                await window.fastWord('zhe', '这')
            }
        })
        await page.keyboard.type('hz')
        assert.equal(await page.evaluate(() => window.output), '和这'.repeat(10) + 'hz')
        console.log('Fast IME: only committed Chinese reaches xterm.onData; following literal hz preserved')
    } finally {
        await browser.close()
    }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
