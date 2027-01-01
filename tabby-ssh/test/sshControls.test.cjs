/* Run in CI: node tabby-ssh/test/sshControls.test.cjs */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path').posix
const ts = require('typescript')
const vm = require('node:vm')

function method (file, className, name) {
    const text = fs.readFileSync(file, 'utf8')
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const type = tree.statements.find(x => ts.isClassDeclaration(x) && x.name?.text === className)
    return type.members.find(x => x.name?.getText(tree) === name).getText(tree)
}
const copy = method('tabby-ssh/src/components/sshTab.component.ts', 'SSHTabComponent', 'copyConnectionDetail')
const confirm = method('tabby-ssh/src/components/sftpTransferDestinationModal.component.ts', 'SFTPTransferDestinationModalComponent', 'confirm')
const cancel = method('tabby-ssh/src/components/sftpTransferDestinationModal.component.ts', 'SFTPTransferDestinationModalComponent', 'cancel')
const focus = method('tabby-ssh/src/components/sshTab.component.ts', 'SSHTabComponent', 'focusPathTerminal')
const finish = method('tabby-ssh/src/components/sshTab.component.ts', 'SSHTabComponent', 'finishPathEdit')
class SplitTabComponent {
    getFocusedTab () { return this.focused }
    focus (pane) { this.focused = pane }
}
const modalMember = name => method('tabby-ssh/src/components/sftpTransferDestinationModal.component.ts', 'SFTPTransferDestinationModalComponent', name)
const closeFromButton = method('tabby-core/src/components/tabHeader.component.ts', 'TabHeaderComponent', 'closeFromButton')
const terminalMouse = method('tabby-terminal/src/api/baseTerminalTab.component.ts', 'BaseTerminalTabComponent', 'attachTermContainerHandlers')
const panelMethods = ['navigateToTmuxPane', 'followDirectory', 'followMode', 'setFollow', 'canFollow', 'followStates', 'history', 'cursor', 'documents', 'selectDocument', 'closeDocument', 'navigate', 'showLocation', 'stepHistory', 'backToFiles',
    'canGoForward', 'canGoBack', 'close'].map(name => method('tabby-ssh/src/components/sftpPanel.component.ts', 'SFTPPanelComponent', name)).join('\n')
const program = `class Copy { ${copy} ${focus} ${finish} } class Header { ${closeFromButton} } class Panel { ${panelMethods} }
class TerminalMouse { ${terminalMouse} }
exports.TerminalMouse = TerminalMouse;
class Destination { ${modalMember('editVersion')}
${modalMember('setDestination')} ${modalMember('suggestShellPath')} ${confirm} ${cancel} }\nexports.Panel = Panel; exports.Header = Header; exports.Copy = Copy; exports.Destination = Destination`
const js = ts.transpileModule(program, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
const moduleExports = {}
const Platform = { Windows: 1, Linux: 2, macOS: 3 }
vm.runInNewContext(js, { exports: moduleExports, Platform, auditTime: () => {}, path, document: { activeElement: null }, SplitTabComponent, sortSFTPFiles: files => files })

async function main () {
    // Exercise both phases of the real terminal handler; don't touch an OS clipboard.
    for (const platform of Object.values(Platform)) {
        const t = new moduleExports.TerminalMouse()
        const calls = []
        let emit
        t.hostApp = { platform }
        t.platform = t.hostWindow = {}
        t.frontend = { mouseEvent$: {}, resize$: { pipe () {} } }
        t.termContainerSubscriptions = { subscribe (source, cb) { if (source === t.frontend.mouseEvent$) emit = cb } }
        t.detachTermContainerHandlers = () => {}
        t.multifocus = { cancel () {} }
        t.handleRightMouseDown = () => calls.push('down')
        t.handleRightMouseUp = () => calls.push('up')
        t.attachTermContainerHandlers()
        for (const [button, ctrlKey, secondary] of [[0, false, false], [0, true, platform === Platform.macOS], [2, false, true]]) {
            calls.length = 0
            for (const type of ['mousedown', 'mouseup']) emit({ type, button, which: button + 1, ctrlKey })
            assert.deepEqual(calls, secondary ? ['down', 'up'] : [])
        }
    }

    await copyChecks()

    const scope = {}
    const base = name => method('tabby-terminal/src/api/baseTerminalTab.component.ts', 'BaseTerminalTabComponent', name)
    const child = name => method('tabby-ssh/src/components/sshTab.component.ts', 'SSHTabComponent', name)
    const release = method('tabby-terminal/src/frontends/xtermFrontend.ts','XTermFrontend','releaseHiddenRenderer')
    const sleepMethods = [child('planSleep'),child('toggleKeepAwake')].join('\n')
    const delay = {}, models = {}
    vm.runInNewContext(ts.transpileModule('class XTermFrontend {' + release + '} class Tab {' + sleepMethods +
        '} exports.Front = XTermFrontend; exports.Tab = Tab', {compilerOptions:{target:ts.ScriptTarget.ES2020}}).outputText,
    {exports:models, setTimeout(fn,ms){ delay.fn=fn; delay.ms=ms; return 1 }, clearTimeout(){delete delay.fn}})
    const sleeper = Object.assign(new models.Tab(),{config:{store:{ssh:{sleepInactive:true}}}, visibility:{value:false},
        frontend:new models.Front(), session:{open:true}})
    let disposed = 0
    sleeper.frontend.webGLAddon = {dispose(){disposed++}}
    sleeper.planSleep()
    assert.equal(delay.ms,120000)
    sleeper.visibility.value = true
    delay.fn()
    assert.equal(disposed,0)
    sleeper.visibility.value = false
    sleeper.planSleep()
    delay.fn()
    assert.equal(disposed,1)
    assert(sleeper.sleeping && sleeper.session.open)
    sleeper.toggleKeepAwake()
    assert(!sleeper.sleeping && !delay.fn)

    const inputCode = 'class Base {' + base('sendInput') + ' ' + base('paste') + '} class SSH extends Base {' +
        ['terminalInputEnabled', 'paste', 'uploadClipboardImage'].map(child).join('\n') + '} exports.SSH = SSH'
    vm.runInNewContext(ts.transpileModule(inputCode, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText,
        { exports: scope, Buffer, Platform, randomBytes: require('node:crypto').randomBytes, OSC_FOCUS_IN: Buffer.alloc(0), OSC_FOCUS_OUT: Buffer.alloc(0) })
    const sends = [], notices = [], uploads = [], dialogs = [], ssh = new scope.SSH()
    let text = 'from clipboard', imageReads = 0, response = 0
    const data = Buffer.from('synthetic screenshot')
    const sftp = { uploadBuffer: async (file, bytes) => { assert.equal(bytes, data); uploads.push(file) } }
    const connection = { open: true, profile: { options: { host: 'target', port: 2222 } }, authUsername: 'user', openSFTP: async () => sftp }
    const settings = { imagePasteMode: 'smart' }
    Object.assign(ssh, { hasFocus: true, inputGeneration: 0, ngbModal: { hasOpenModals: () => false },
        sshSession: connection, hostApp: { platform: Platform.Windows }, session: { open: true, feedFromTerminal: b => sends.push(b.toString()) },
        config: { store: { terminal: {}, ssh: settings } }, notifications: { notice: m => notices.push(m), error: assert.fail },
        platform: { readClipboard: () => text, readClipboardImage: () => { imageReads++; return { data } },
            showMessageBox: async dialog => { dialogs.push(dialog); return { response } } } })
    await ssh.paste()
    assert.deepEqual(sends, ['from clipboard'])
    assert.equal(imageReads, 0, 'text wins over image')
    await ssh.uploadClipboardImage()
    assert.match(uploads[0], /^\/tmp\/tabby-clipboard-[0-9a-f]{32}\.png$/)
    assert.equal(sends[1], uploads[0], 'explicit shortcut prioritizes image and inserts only the path')
    text = ''
    await ssh.paste()
    assert.equal(uploads.length, 2)
    assert.equal(sends[2], uploads[1])
    assert.equal(dialogs.length, 0)
    assert.equal(imageReads, 2)
    settings.imagePasteMode = 'confirm'
    await ssh.paste()
    assert.match(dialogs[0].message, /user@target:2222/)
    assert.equal(uploads.length, 2, 'cancel must not upload')
    response = 1
    await ssh.paste()
    assert.equal(uploads.length, 3)
    settings.imagePasteMode = 'text'
    await ssh.paste()
    assert.equal(imageReads, 4, 'text-only paste must not even decode the image')
    await ssh.uploadClipboardImage()
    assert.equal(dialogs.length, 3)
    assert.equal(uploads.length, 4)
    settings.imagePasteMode = 'smart'
    ssh.hasFocus = false
    await ssh.paste()
    assert.equal(imageReads, 5, 'do not upload to background panes during broadcast')
    ssh.hasFocus = true
    const delayed = ssh.paste()
    ssh.sshSession = { ...connection }
    await delayed
    assert.equal(uploads.length, 4, 'reconnect while opening SFTP cancels the upload')
    let complete
    const finished = new Promise(resolve => { complete = resolve })
    sftp.uploadBuffer = async file => { uploads.push(file); await finished }
    const pendingPaste = ssh.paste()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(uploads.length, 5)
    const duplicate = ssh.paste()
    ssh.inputGeneration++
    complete()
    await Promise.all([pendingPaste, duplicate])
    assert.equal(uploads.length, 5, 'ignore duplicate pastes during upload')
    assert.equal(sends.length, 5, 'no late input after focus changes')
    assert.match(notices.at(-1), /未插入路径/)
    ssh.readOnly = true
    ssh.sendInput('key or broadcast')
    await ssh.paste()
    await ssh.uploadClipboardImage()
    assert.equal(uploads.length, 5)
    assert.equal(sends.length, 5)
    const policy = {}
    vm.runInNewContext(ts.transpileModule(fs.readFileSync('tabby-ssh/src/session/paneAttention.ts','utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText, { exports: policy })
    const attention = new policy.PaneAttention('id', 0)
    assert.equal(attention.sample('id|1|0|0||codex', 0), null)
    assert.match(attention.sample('id|1|0|0||codex', 60100), /非完成/)
    assert.match(attention.sample('id|2|1|0||codex', 61000), /响铃/)
    assert.match(attention.sample('id|3|0|0||bash', 62000), /退出码未知/)
    assert.match(attention.sample('id|3|0|1|2|bash', 63000), /退出：2/)
    assert.throws(() => attention.sample('other|3|0|0||bash', 65000))
    const copied = []
    const c = new moduleExports.Copy()
    c.profile = { options: { host: '192.168.1.2', port: 2222 } }
    c.platform = { setClipboard: content => copied.push(content.text) }
    c.copyConnectionDetail('host')
    c.copyConnectionDetail('port')
    c.copyConnectionDetail('address')
    c.profile.options.host = '2001:db8::1'
    c.profile.options.port = undefined
    c.copyConnectionDetail('address')
    assert.deepEqual(copied, ['192.168.1.2', '2222', '192.168.1.2:2222', '[2001:db8::1]:22'])

    const split = c.parent = new SplitTabComponent()
    let terminalFocus = 0
    c.frontend = { focusNow () { terminalFocus++ } }
    const events = []
    const enter = { preventDefault () { events.push('prevent') }, stopPropagation () { events.push('stop') } }
    c.finishPathEdit({ ...enter, isComposing: true })
    assert.equal(split.getFocusedTab(), undefined)
    c.finishPathEdit(enter)
    assert.deepEqual(events, ['prevent', 'stop'])
    assert.equal(split.getFocusedTab(), c)
    c.focusPathTerminal()
    assert.equal(terminalFocus, 2)
    c.parent = null
    c.focusPathTerminal()
    assert.equal(terminalFocus, 3)

    const d = new moduleExports.Destination()
    const closed = []
    d.translate = { instant: message => message }
    d.modal = { close: value => closed.push(value), dismiss: () => closed.push('dismissed') }
    d.session = { openSFTP: async () => ({ stat: async name => ({ isDirectory: name !== '/file' }) }) }
    d.destinationPath = 'relative'
    await d.confirm()
    assert.equal(d.error, 'Enter an absolute destination directory')
    assert.equal(closed.length, 0)
    d.destinationPath = '/file'
    await d.confirm()
    assert.equal(d.error, 'Destination is not a directory')
    assert.equal(closed.length, 0)
    d.destinationPath = '/dir with spaces'
    await d.confirm()
    assert.equal(closed[0], '/dir with spaces')
    let deliver
    const suggest = d.suggestShellPath(() => new Promise(resolve => { deliver = resolve }))
    d.setDestination('/typed')
    deliver('/slow')
    await suggest
    assert.equal(d.destinationPath, '/typed')
    d.session.openSFTP = async () => ({ stat: () => new Promise(resolve => { deliver = resolve }) })
    const validating = d.confirm()
    await Promise.resolve()
    await new Promise(resolve => setImmediate(resolve))
    d.setDestination('/changed')
    deliver({ isDirectory: true })
    await validating
    assert.equal(closed.length, 1)

    const h = new moduleExports.Header()
    h.tab = { title: 'SSH' }
    h.config = { store: { terminal: { closeButtonWithoutConfirmation: false } } }
    let calls = 0
    let prompts = 0
    let choice = 0
    h.translate = d.translate
    h.platform = { showMessageBox: async () => { prompts++; return { response: choice } } }
    h.app = { closeTab: async tab => { assert.equal(tab, h.tab); calls++ } }
    const click = { stopPropagation () {} }
    await h.closeFromButton(click)
    assert.equal(calls, 0)
    choice = 1
    await h.closeFromButton(click)
    h.config.store.terminal.closeButtonWithoutConfirmation = true
    await h.closeFromButton(click)
    assert.equal(prompts, 2)
    assert.equal(calls, 2)

    const panel = new moduleExports.Panel()
    const pending = {}
    Object.assign(panel, { navigationVersion: 0, pathChange: { next () {} }, clearFilter () {}, updateFilteredList () {},
        sftp: { readdir: name => new Promise(resolve => { pending[name] = resolve }) } })
    const a = panel.navigate('/a')
    const b = panel.navigate('/b')
    pending['/b'](['b'])
    await b
    pending['/a'](['a'])
    await a
    assert.equal(panel.path, '/b')
    assert.deepEqual(panel.fileList, ['b'])
    assert.equal(panel.canGoBack, false, 'an obsolete directory read must not enter history')
    panel.host = { nativeElement: { contains: () => false } }
    panel.notifications = { error () {} }
    panel.sftp.readdir = async name => {
        if (name === '/unreadable') { throw new Error('permission denied') }
        return []
    }
    await panel.navigate('/docs')
    const file = { name: 'README.md', fullPath: '/docs/README.md' }
    await panel.showLocation({ path: '/docs', file }, null)
    const list = panel.fileList
    panel.backToFiles()
    assert.equal(panel.preview, null)
    assert.equal(panel.fileList, list, 'return reuses the current directory listing')
    assert.ok(panel.canGoForward)
    await panel.stepHistory(1)
    assert.equal(panel.preview, file)
    await panel.stepHistory(-1)
    await panel.navigate('/docs')
    await panel.navigate('/unreadable')
    assert.equal(panel.path, '/docs')
    assert.ok(panel.canGoForward, 'refresh and failed navigation preserve forward history')
    await panel.stepHistory(-1)
    assert.equal(panel.path, '/b')
    await panel.navigate('/new')
    assert.equal(panel.canGoForward, false, 'a new destination drops the old forward branch')
    Object.assign(panel, { editingPath: null, ngbModal: { hasOpenModals: () => false }, tmuxSelectedPaneChange: {emit () {} } })
    panel.host.nativeElement.querySelector = () => null
    panel.setFollow('cwd')
    let reads = 0
    panel.sftp.readdir = async () => { reads++; return [] }
    await panel.followDirectory('a', '/logs', () => true)
    await panel.followDirectory('a', '/logs', () => true)
    assert.equal(reads, 1)
    await panel.navigate('/manual')
    await panel.followDirectory('a', '/logs', () => true)
    assert.equal(panel.path, '/manual')
    assert.equal(panel.followPaused, true)
    panel.setFollow('pane')
    await panel.followDirectory('a', '/logs', () => true)
    await panel.navigate('/manual')
    await panel.followDirectory('a', '/other', () => true)
    assert.equal(panel.path, '/manual')
    await panel.followDirectory('b', '/new', () => true)
    assert.equal(panel.path, '/new')
    await panel.followDirectory('a', '/other', () => true)
    assert.equal(panel.path, '/manual')
    panel.preview = file
    await panel.followDirectory('b', '/logs', () => true)
    assert.equal(panel.preview, file)
    panel.preview = null
    panel.setFollow('cwd')
    let live = true
    const stale = panel.followDirectory('b', '/slow', () => live)
    live = false
    await stale
    assert.equal(panel.path, '/manual')
    panel.paneChosen = {emit(){}}
    panel.session = {queryTmux:async()=>'/explicit'}
    await panel.navigateToTmuxPane('%4')
    await panel.followDirectory('a','/auto',()=>true)
    assert.equal(panel.path,'/explicit')
    assert.equal(panel.followMode,'off')
    assert.equal(panel.tmuxSelectedPane,'%4')
    let closes = 0
    panel.closed = { emit () { closes++ } }
    panel.close()
    assert.equal(closes, 1)
    d.cancel()
    assert.equal(closed[1], 'dismissed')
    console.log('sshControls: copy and destination validation passed')
}
main().catch(error => { console.error(error); process.exitCode = 1 })

async function copyChecks () {
    const actions = {}
    const guards = ['copyTerminalSelection', 'handleRightMouseUp'].map(n =>
        method('tabby-terminal/src/api/baseTerminalTab.component.ts', 'BaseTerminalTabComponent', n)).join('\n')
    const frontendCopy = method('tabby-terminal/src/frontends/xtermFrontend.ts', 'XTermFrontend', 'copySelection')
    const tmuxCopy = method('tabby-ssh/src/components/sshTab.component.ts', 'SSHTabComponent', 'copyTmuxBuffer')
    const uiCode = 'class Actions { ' + guards + '\n' + tmuxCopy + ' } class Frontend { ' + frontendCopy + ' } exports.Actions=Actions;exports.Frontend=Frontend'
    vm.runInNewContext(ts.transpileModule(uiCode, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText,
        { exports: actions, Buffer, document: { hasFocus: () => true } })
    const local = new actions.Actions(), front = new actions.Frontend()
    let selection = '连续多行\n'.repeat(60000), copied = '', pasted = 0, reports = 0
    const config = { store: { terminal: { protectFullscreenClipboard: true, copyAsHTML: true, rightClick: 'clipboard' } } }
    const platformIO = { setClipboard: x => { copied = x.text } }
    Object.assign(front, { hasSelection: () => !!selection, getSelection: () => selection, clearSelection: () => { selection = '' },
        configService: config, platformService: platformIO, getSelectionAsHTML: () => { throw Error('HTML not supported') } })
    Object.assign(local, { frontend: front, config, platform: platformIO, copyRemoteDrag: () => false, paste: () => pasted++,
        notifications: { notice: () => reports++, error: assert.fail }, translate: { instant: x => x } })
    const originalText = selection
    local.rightMouseDownTime = Date.now()
    await local.handleRightMouseUp({ preventDefault () {}, stopPropagation () {} })
    assert.equal(pasted, 0)
    assert.equal(copied, originalText)
    assert.equal(reports, 1)
    assert.equal(local.copyTerminalSelection(false), false, 'plain Ctrl+C can interrupt')
    selection = '   '
    assert.equal(local.copyTerminalSelection(false), true)
    assert.equal(copied, originalText)
    selection = '短文本'
    local.copyTerminalSelection()
    assert.equal(copied, '短文本')
    let reads = 0
    Object.assign(local, { hasFocus: true, profile: { options: { host: 'localhost' } }, session: { shell: {} },
        sshSession: { open: true, workbench: async (_ch, _socket, _exe, action) => {
            if (action === 'buffer-read') { reads++ }
            return { focus: 'pane', clipboard: { token: 'same', size: Buffer.byteLength(originalText), data: Buffer.from(originalText).toString('base64') } }
        } } })
    platformIO.showMessageBox = async () => ({ response: 0 })
    await local.copyTmuxBuffer()
    assert.equal(reads, 0, 'cancel must not read remote data')
    platformIO.showMessageBox = async () => ({ response: 1 })
    await local.copyTmuxBuffer()
    assert.equal(copied, originalText)
    assert.equal(reads, 1)
    platformIO.showMessageBox = async () => { local.session = { shell: {} }; return { response: 1 } }
    await local.copyTmuxBuffer()
    assert.equal(reads, 1, 'replaced tab must not read a buffer')
}
