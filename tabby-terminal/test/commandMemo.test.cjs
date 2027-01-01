// CI: exercise the production format, modal actions and target routing, without a live user's shell.
const fs = require('node:fs')
const assert = require('node:assert/strict')
const ts = require('typescript')
function load (path, deps = {}) {
    const source = fs.readFileSync(path, 'utf8')
    const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020,
        experimentalDecorators: true, module: ts.ModuleKind.CommonJS } }).outputText
    const exports = {}
    Function('exports', 'require', js)(exports, name => { assert.ok(name in deps, name); return deps[name] })
    return exports
}

async function main () {
    const api = load('tabby-terminal/src/memo/entries.ts')
    const command = { title: 'Directory', kind: 'command', value: 'pwd', enter: false, shortcut: 'Ctrl-Alt-J' }
    const keys = { title: 'Detach', kind: 'keys', value: 'Ctrl-B d', enter: false, shortcut: 'F6' }
    assert.equal(api.memoInput(command), 'pwd')
    assert.equal(api.memoInput({ ...command, enter: true }), 'pwd\r')
    assert.equal(api.memoInput(keys), '\x02d')
    assert.deepEqual(api.importMemo(api.exportMemo([command, keys])), [command, keys])
    assert.deepEqual(api.importMemo(api.exportMemo([{ ...command, host: 'secret-host' }])), [command])
    assert.equal(api.portableChord('Ctrl-⌘-⌥-J'), 'Ctrl-Meta-Alt-J')
    for (const text of ['{}', '[]', '{"format":"tabby-command-memo","version":2}', 'not JSON', 'x'.repeat(api.MAX_FILE_BYTES+1)]) {
        assert.throws(() => api.importMemo(text))
    }
    for (const entry of [{ ...command, shortcut: 'A' }, { ...command, value: 'a\nb' }, { ...command, value: 'x\x1b' },
        { ...keys, value: 'Ctrl-B Unknown' }]) assert.throws(() => api.checkedEntries([entry]))
    assert.throws(() => api.checkedEntries([command, command]))
    const template = { ...command, value: 'docker logs --tail {{行数:200}} {{服务:api|web}} {{目录}}', kind: 'template' }
    assert.deepEqual(api.importMemo(api.exportMemo([template])), [template])
    const fields = api.memoFields(template.value)
    fields[2].value = "a'b $(whoami)"
    assert.equal(api.expandMemo(template.value, fields), "docker logs --tail '200' 'api' 'a'\\''b $(whoami)'")
    fields[0].value = 'x'
    assert.throws(() => api.expandMemo(template.value, fields))
    fields[0].value = '20'
    fields[2].value = 'x\n'
    assert.throws(() => api.expandMemo(template.value, fields))
    assert.throws(() => api.memoFields('echo "{{目录}}"'))
    assert.throws(() => api.memoFields('echo {{x}}; bad'))
    assert.throws(() => api.memoInput(template))
    const ng = { Component: () => x => x, Injectable: () => x => x }
    const { MemoModalComponent } = load('tabby-terminal/src/memo/memoModal.component.ts', {
        '@angular/core': ng, 'tabby-settings': {}, './entries': api,
    })
    const config = { store: { terminal: { commandMemo: [command] }, unrelated: 'untouched' }, save: async () => {} }
    const hotkeys = { isEnabled: () => true, isStrokeReserved: () => false }
    const panel = new MemoModalComponent({ close () {} }, {}, {}, config, hotkeys)
    const file = json => ({ files: [{ size: Buffer.byteLength(json), text: async () => json }], value: 'picked' })
    await panel.load(file(api.exportMemo([keys])))
    assert.deepEqual(panel.entries, [keys])
    assert.deepEqual(config.store.terminal.commandMemo, [command])
    await panel.load(file('invalid'))
    assert.deepEqual(panel.entries, [keys])
    hotkeys.isStrokeReserved = () => true
    await panel.save()
    assert.deepEqual(config.store.terminal.commandMemo, [command])
    hotkeys.isStrokeReserved = () => false
    await panel.save()
    assert.deepEqual(config.store.terminal.commandMemo, [keys])
    assert.equal(config.store.unrelated, 'untouched')

    const keyboard = load('tabby-core/src/services/hotkeys.util.ts')
    class SplitTabComponent { getFocusedTab () { return this.focused } }
    class Terminal {
        hasFocus = true
        session = { open: true }
        terminalInputEnabled = true
        element = { nativeElement: {} }
        sent = []
        sendInput (s) { this.sent.push(s) }
        addEventListenerUntilDestroyed (_, type, cb, capture) { assert.equal(type, 'keydown'); assert.equal(capture, true); this.press = cb }
    }
    const { MemoToolbar, MemoShortcuts } = load('tabby-terminal/src/memo/integration.ts', {
        '@angular/core': ng, 'tabby-core': { ...keyboard, SplitTabComponent, ToolbarButtonProvider: class {} },
        '../api/decorator': { TerminalDecorator: class {} }, '../api/baseTerminalTab.component': { BaseTerminalTabComponent: Terminal },
        './memoModal.component': { MemoModalComponent }, './entries': api, '../icons/command-memo.svg': '<svg/>',
    })
    global.HTMLTextAreaElement = class { dataset = {}; classList = { contains: key => key === 'xterm-helper-textarea' } }
    const textarea = new HTMLTextAreaElement()
    global.document = { activeElement: textarea, hasFocus: () => true }
    const sessionTab = new Terminal(), split = new SplitTabComponent()
    split.focused = sessionTab
    const dialogs = { hasOpenModals: () => false, open: () => ({ componentInstance: panel, hidden: { subscribe () {} } }) }
    const toolbar = new MemoToolbar(dialogs, { activeTab: split }, { instant: s => s })
    const button = toolbar.provide()[0]
    assert.ok(button.weight > 0 && button.weight < 10)
    button.click()
    assert.ok(panel.send(command))
    split.focused = new Terminal()
    assert.equal(panel.send(command), false, 'never retarget to another pane')
    split.focused = sessionTab
    sessionTab.session = { open: true }
    assert.equal(panel.send(command), false, 'never send to replacement session')

    config.store.terminal.commandMemo = [command]
    new MemoShortcuts(config, hotkeys, dialogs).attach(sessionTab)
    const event = { type: 'keydown', timeStamp: 42, key: 'j', code: 'KeyJ', target: textarea, ctrlKey: true, altKey: true,
        getModifierState: () => false, preventDefault () {}, stopImmediatePropagation () {} }
    sessionTab.press(event)
    sessionTab.press({ ...event, repeat: true })
    sessionTab.press({ ...event, isComposing: true })
    sessionTab.press({ ...event, keyCode: 229 })
    hotkeys.isStrokeReserved = () => true
    sessionTab.press(event)
    hotkeys.isStrokeReserved = () => false
    sessionTab.terminalInputEnabled = false
    sessionTab.press(event)
    assert.deepEqual(sessionTab.sent, ['pwd', 'pwd'])
    console.log('Command memo: round-trip, import preview, validation, focused pane and hotkeys passed')
}
main().catch(err => { console.error(err); process.exitCode = 1 })
