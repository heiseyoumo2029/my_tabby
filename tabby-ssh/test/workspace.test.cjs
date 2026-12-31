// Linux CI installs these libraries in its isolated NODE_PATH.
const fs = require('node:fs')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const ts = require('typescript')
const { JSDOM } = require('jsdom')
const { pathToFileURL } = require('node:url')

function load (file, imports = {}) {
    const source = fs.readFileSync(file, 'utf8')
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } })
    const exports = {}
    vm.runInNewContext(outputText, { exports, Buffer, require (name) { assert.ok(name in imports, name); return imports[name] } })
    return exports
}

async function main () {
    const themeModule = load('tabby-terminal/src/tmuxThemes.ts', {
        '../../contrib/tmux-presets/themes.json': JSON.parse(fs.readFileSync('contrib/tmux-presets/themes.json', 'utf8')),
    })
    const { tmuxThemes, tmuxTerminalScheme, terminalContrast } = themeModule
    const { tmuxAppearance } = load('tabby-ssh/src/session/tmuxAppearance.ts', { 'tabby-terminal': themeModule })
    assert.equal(tmuxThemes.length, 20)
    assert.equal(tmuxThemes.filter(t => t.light).length, 4)
    const classic = tmuxTerminalScheme(tmuxThemes[0])
    assert.equal(classic.name, 'tmux · DBDS Classic')
    assert.equal(classic.minimumContrastRatio, undefined)
    assert.equal(terminalContrast(5, classic), 5)
    const clear = tmuxThemes.find(t => t.id === 'clear')
    const scheme = tmuxTerminalScheme(clear)
    scheme.colors[8] = '#000000'
    assert.notEqual(clear.ansi[8], scheme.colors[8])
    assert.equal(terminalContrast(4, scheme), 9)
    assert.equal(terminalContrast(11, scheme), 11)
    assert.equal(terminalContrast(NaN, { minimumContrastRatio: 'bad' }), 4)
    const look = { theme: 'clear', labels: 'directory', position: 'bottom', processColors: true }
    assert.deepEqual({ ...tmuxAppearance({ ...look, base: true, reload: true, target: 'ignored' }) }, look)
    for (const invalid of [{ theme: 'missing' }, { position: 'side' }, { labels: 'bad' }, { processColors: 1 }]) {
        assert.equal(tmuxAppearance({ ...look, ...invalid }), null)
    }
    const source = fs.readFileSync('tabby-ssh/src/components/sshSettingsTab.component.ts', 'utf8')
    const tree = ts.createSourceFile('settings.ts', source, ts.ScriptTarget.Latest, true)
    const settings = tree.statements.find(n => ts.isClassDeclaration(n) && n.name.text === 'SSHSettingsTabComponent')
    const members = ['preset', 'themes', 'selectTheme', 'previewTheme', 'activeSlot', 'canUndoScheme', 'saveAppearance', 'undoScheme']
        .map(k => settings.members.find(m => m.name?.getText(tree) === k).getText(tree)).join('\n')
    const presetUI = vm.runInNewContext(ts.transpileModule('new (class { ' + members + ' })()', {
        compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText, { tmuxThemes, tmuxTerminalScheme, tmuxAppearance })
    assert.equal(presetUI.preset.theme, 'classic')
    presetUI.preset.position = 'bottom'
    presetUI.selectTheme('original')
    assert.deepEqual({ ...presetUI.preset }, { theme: 'original', labels: 'directory', position: 'top', processColors: true, base: false, reload: false })
    presetUI.preset.base = true
    presetUI.selectTheme('classic')
    assert.equal(presetUI.preset.position, 'bottom')
    assert.equal(presetUI.preset.base, false)
    assert.equal(presetUI.preset.labels, 'process')
    const terminal = { colorScheme: classic, lightColorScheme: { name: 'day' } }
    const ssh = { tmuxAppearance: null }
    presetUI.config = { store: { terminal, ssh, appearance: { colorSchemeMode: 'auto' } }, save: async () => {} }
    presetUI.platform = { getTheme: () => 'dark' }
    presetUI.selectTheme('clear')
    await presetUI.saveAppearance(false)
    assert.equal(ssh.tmuxAppearance.theme, 'clear')
    assert.equal(terminal.colorScheme, classic)
    await presetUI.saveAppearance(true)
    assert.equal(terminal.colorScheme.minimumContrastRatio, 9)
    assert.equal(terminal.lightColorScheme.name, 'day')
    assert.equal(presetUI.canUndoScheme, true)
    await presetUI.undoScheme()
    assert.equal(terminal.colorScheme, classic)
    assert.equal(presetUI.canUndoScheme, false)
    presetUI.platform.getTheme = () => 'light'
    presetUI.selectTheme('paper')
    presetUI.config.save = async () => { throw Error('write failed') }
    await presetUI.saveAppearance(true)
    assert.equal(ssh.tmuxAppearance.theme, 'clear')
    assert.equal(terminal.lightColorScheme.name, 'day')

    const md = load('tabby-ssh/src/session/recentDocument.ts', { path: require('node:path') })
    const candidates = (text, selected) => Array.from(md.documentCandidates(text, selected))
    assert.deepEqual(candidates('点击阅读 BROWSER_ARCHITECTURE.md'), ['BROWSER_ARCHITECTURE.md'])
    assert.deepEqual(candidates('docs/old.md\n`项目 文档.md`\ndocs/new.md docs/new.md'), ['docs/new.md', '项目 文档.md', 'docs/old.md'])
    assert.deepEqual(candidates('https://example.org/README.md file:///tmp/other.md'), [])
    assert.deepEqual(candidates('/srv/a b.md', true), ['/srv/a b.md'])
    assert.equal(md.remoteDocumentPath('README.md', '/srv/project'), '/srv/project/README.md')
    assert.equal(md.remoteDocumentPath('README.md', null), null)
    assert.equal(md.remoteDocumentPath('/srv/p.md', null), '/srv/p.md')
    assert.deepEqual(Array.from(md.documentCandidates('a.md https://example.org/web.pdf\n"图 1.PDF" a.pdf', false, 'PDF')), ['a.pdf', '图 1.PDF'])
    assert.deepEqual(candidates('a.pdf'), [])
    assert.equal(md.remoteDocumentPath('a.pdf', '/docs', 'PDF'), '/docs/a.pdf')
    assert.equal(md.remoteDocumentPath('a.md', '/docs', 'PDF'), null)
    assert.equal(md.remoteDocumentPath('file:///a.pdf', null, 'PDF'), null)
    const window = new JSDOM('').window
    const preview = load('tabby-ssh/src/session/filePreview.ts', {
        '../../node_modules/marked/lib/marked.esm.js': await import(pathToFileURL(require.resolve('marked')).href),
        dompurify: { default: require('dompurify')(window) },
    })
    const doc = window.document.createElement('article')
    doc.innerHTML = preview.renderMarkdown('# Heading\n\n**safe** [text](https://example.org) ![remote](https://example.org/image)\n\n<img src="file:///test">\n\n<script>notExecutable()</script>')
    assert.equal(doc.querySelector('h1').textContent, 'Heading')
    assert.equal(doc.querySelector('strong').textContent, 'safe')
    assert.equal(doc.querySelector('a,img,script,[src],[href]'), null)
    const links = []
    doc.innerHTML = preview.renderMarkdown('[one](../notes/a%20b.md) [web](https://host/evil.md) [bad](javascript:alert.md)', links)
    assert.deepEqual(links, ['../notes/a b.md'])
    assert.equal(doc.querySelector('span.doc-ref-0')?.textContent, 'one')
    assert.equal(doc.querySelector('a,script,[href],[src]'), null)
    for (const url of ['file:///bad.md', '%2Fetc/hidden.md', '%5C%5Cserver/a.md', 'https%3A//bad/a.md', 'bad%00.pdf', '/bad.md', '%xy.md']) {
        assert.equal(preview.relativeDocument(url), null)
    }
    // Presentation must not require attributes, remote resources or trusted HTML.
    doc.innerHTML = preview.renderMarkdown('> quote\n\n| name | value |\n|---|---|\n| a | b |\n\n```js\n<plain>\n```\n\n<input class="remote">')
    assert.equal(doc.querySelector('blockquote').textContent.trim(), 'quote')
    assert.equal(doc.querySelector('tbody td').textContent, 'a')
    assert.equal(doc.querySelector('pre code').textContent.trim(), '<plain>')
    assert.equal(doc.querySelector('input, plain'), null)
    assert.ok([...doc.querySelectorAll('*')].every(el => el.attributes.length === 0))
    assert.equal(preview.previewType('x.MD'), 'markdown')
    assert.equal(preview.previewType('x.PDF'), 'application/pdf')
    assert.equal(preview.previewLimit('application/pdf'), 50 * 1024 * 1024)
    assert.equal(preview.previewLimit('image/png'), 8 * 1024 * 1024)
    assert.equal(preview.previewLimit('markdown'), 512 * 1024)
    assert.ok(preview.looksLikePDF(Buffer.from('%PDF-1.7\r\n...\n%%EOF\n')))
    assert.ok(preview.looksLikePDF(Buffer.from('%PDF-2.0\n...\n%%EOF')))
    for (const bad of ['<html>%PDF-1.4\n%%EOF', '%PDF-1.7\ntruncated', '%PDF-9.9\n%%EOF']) {
        assert.equal(preview.looksLikePDF(Buffer.from(bad)), false)
    }
    assert.equal(preview.previewType('x.SVG'), null)
    assert.equal(preview.previewType('x.constructor'), null)
    assert.equal(preview.rasterMatches('image/png', Buffer.from('89504e470d0a1a0a', 'hex')), true)
    assert.equal(preview.rasterMatches('image/png', Buffer.from('<svg/>')), false)
    let closes = 0, opens = 0
    let chunks = ['hi', '']
    const open = async () => { opens++; return { read: async () => Buffer.from(chunks.shift()), close: async () => { closes++ } } }
    const read = (size, cancel = () => false) => preview.readPreview(open, size, 3, cancel)
    assert.equal((await read(2)).toString(), 'hi')
    await assert.rejects(read(4), /limit/)
    chunks = ['ab', 'cd']
    await assert.rejects(read(0), /limit/)
    assert.equal(await read(1, () => true), null)
    assert.equal(opens, 3)
    assert.equal(closes, 3)

    const { commandInput } = load('tabby-ssh/src/session/shellCommands.ts')
    assert.equal(commandInput({ text: 'pwd' }), 'pwd')
    assert.equal(commandInput({ text: 'pwd', execute: true }), 'pwd\r')
    for (const text of ['pwd\r', 'pwd\n', 'pwd\x03', '  ']) assert.equal(commandInput({ text }), null)

    const { compositionKeyDecision: ime, deferLetterToKeypress: defer } = load('tabby-terminal/src/frontends/compositionKeys.ts')
    assert.ok(defer({ key: 'd' }))
    assert.ok(!defer({ key: 'd', ctrlKey: true }))
    assert.equal(ime({ key: 'd', type: 'keypress' }), true)
    assert.equal(ime({ key: 'd', type: 'keypress', isComposing: true }), false)
    assert.equal(ime({ key: 'Process', type: 'keydown', keyCode: 229 }), true)
    window.close()
    console.log('Workspace: Markdown sanitization, bounded file reads, image/command/IME policies passed')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
