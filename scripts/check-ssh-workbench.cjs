// Runs inside the packaged preview on a disposable Windows runner. Use real Angular
// templates and modal services, substituting only SSH metadata and terminal I/O.
module.exports = async function checkWorkbench () {
    const ng = window.nodeRequire('@angular/core')
    const { NgbModal } = window.nodeRequire('@ng-bootstrap/ng-bootstrap')
    const { injector } = ng.getPlatform()._modules[0]
    const zone = injector.get(ng.NgZone)
    const modals = injector.get(NgbModal)
    const plugin = window.pluginModules.find(p => p.pluginName === 'ssh')
    const component = selector => plugin.ɵmod.declarations.find(c => c.ɵcmp?.selectors?.[0]?.[0] === selector)
    const check = (ok, msg) => { if (!ok) throw Error(msg) }
    const flush = async () => {
        await new Promise(resolve => setTimeout(resolve, 60))
        injector.get(ng.ApplicationRef).tick()
    }
    const open = (selector, props) => zone.run(() => {
        const ref = modals.open(component(selector), { animation: false })
        Object.assign(ref.componentInstance, props)
        return ref
    })
    const click = (root, text) => {
        const button = [...root.querySelectorAll('button')].find(b => b.textContent.trim() === text)
        check(button && !button.disabled, 'Missing enabled button: ' + text)
        zone.run(() => button.click())
    }
    // On the disposable hosted runner, exercise the real packaged clipboard
    // adapter and xterm copy implementation, not the developer's clipboard.
    const { XTermFrontend, BaseTerminalTabComponent } = window.nodeRequire('tabby-terminal')
    const { PlatformService } = window.nodeRequire('tabby-core')
    const io = injector.get(PlatformService)
    // Only replace the native picker. Use the installed OS key wrapper and real files.
    const fs = window.nodeRequire('fs/promises'), path = window.nodeRequire('path')
    const dir = await fs.mkdtemp(path.join(window.nodeRequire('os').tmpdir(), 'tabby-draft-'))
    try {
        const filePath = path.join(dir, 'sample.tabbydraft')
        const adapter = Object.create(io)
        adapter.electron = { dialog: {
            showSaveDialog: async () => ({filePath}), showOpenDialog: async () => ({filePaths:[filePath]}),
        } }
        const sample = 'draft round trip 中文'
        await adapter.draftFile('test',sample)
        check(!(await fs.readFile(filePath)).includes(sample), 'Unencrypted draft on disk')
        check(await adapter.draftFile('test') === sample, 'Windows draft round trip failed')
        check(await adapter.draftFile('different').then(() => false, () => true), 'Cross-host draft accepted')
    } finally { await fs.rm(dir,{recursive:true,force:true}) }
    const expected = '大段测试 🌲\r\n'.repeat(85000) + 'end'
    let text = expected
    const front = Object.assign(Object.create(XTermFrontend.prototype), {
        platformService: io, configService: { store: { terminal: { copyAsHTML: true } } },
        xterm: { hasSelection: () => !!text, getSelection: () => text, clearSelection: () => { text = '' } },
    })
    const tabFixture = Object.assign(Object.create(BaseTerminalTabComponent.prototype), {
        frontend: front, config: { store: { terminal: { rightClick: 'clipboard', protectFullscreenClipboard: true } } },
        translate: { instant: x => x }, notifications: { notice () {}, error: msg => { throw Error(msg) } },
        rightMouseDownTime: Date.now(), paste: () => { throw Error('Right click pasted instead of copying') },
    })
    await tabFixture.handleRightMouseUp(new MouseEvent('mouseup', { button: 2 }))
    check(!text && io.readClipboard().replace(/\r\n/g, '\n') === expected.replace(/\r\n/g, '\n'), 'Packaged Windows clipboard lost large Unicode selection')
    io.setClipboard({ text: '' })
    const colors = open('ssh-theme-picker', {})
    try {
        await flush()
        const root = document.querySelector('ssh-theme-picker')
        const ui = colors.componentInstance
        const initial = ui.colors.current
        check(root.querySelectorAll('.themes button').length === 20 && root.querySelectorAll('.slots kbd').length === 3, 'Missing terminal presets')
        const input = root.querySelector('input')
        input.value = '浅色'
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await flush()
        check(root.querySelectorAll('.themes button').length === 4, 'Light theme filter failed')
        const selected = ui.selection
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
        await flush()
        check(ui.selection !== selected && root.querySelector('.sample').textContent.includes(ui.selection.name), 'Color preview navigation failed')
        check(ui.colors.current === initial && root.querySelector('details').textContent.includes('Ctrl-Alt-R'), 'Preview changed local settings or lost shortcut hints')
        ui.previewKeys('tmux 优先')
        check(ui.changes.some(s => s.includes('Ctrl-Alt-Q')), 'No tmux shortcut plan preview')
    } finally { colors.close() }
    await flush()
    for (const [selector, child] of [['ssh-projects', '.tabs'], ['ssh-dual-files', '.panels'], ['ssh-host-overview', '.hosts']]) {
        const dialog = open(selector, {})
        try {
            await flush()
            check(document.querySelector(selector + ' ' + child), 'Cannot mount ' + selector)
        } finally { dialog.close() }
        await flush()
    }
    const ref = open('ssh-workbench', { queryRemote: false })
    try {
        await flush()
        const ui = ref.componentInstance
        const root = document.querySelector('ssh-workbench')
        const pane = { id: '245:$1:@1:%6:17', session: 'work', index: '10.2', title: 'job', window: 'client',
            command: 'mg:codex', path: '/example', active: true, dead: false, activity: 100 }
        ui.sources = [{ title: 'Fixture SSH', path: '/example', tab: { watches: new Map() }, panes: [pane] }]
        ui.rebuild(true)
        await flush()
        const input = root.querySelector('input')
        input.value = 'fixture codex 10'
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await flush()
        check(ui.rows.length === 1 && root.querySelector('.pick').textContent.includes('mg:codex'), 'Search did not locate compound pane query')
        click(root, 'tmux 管理')
        await flush()
        check(root.querySelectorAll('.group').length === 2, 'Missing session/window hierarchy')
        check(root.querySelector('[aria-label="选择收藏位"]')?.options.length === 9, 'Missing tmux favorite slots')
        click(root, '关闭窗口')
        await flush()
        check(ui.pending?.action === 'kill-window' && root.querySelector('.decision'), 'Closing a window must require confirmation')
        click(root, '取消')
        await flush()
        click(root, 'AI 任务')
        await flush()
        check(root.querySelector('.result').textContent.includes('静默'), 'Idle task must not be labelled successful')
    } finally { ref.close() }
    await flush()
    let focus = '123:$1:@1:%1:4'
    const output = []
    const draft = { active:0, slots:['第一行\n**第二行**','',''], versions:[], save(v){ this.slots[this.active] = v }, remember(){} }
    const tab = { hasFocus: true, terminalInputEnabled: true, drafts: { page: () => draft }, session: { shell: {}, open: true },
        sshSession: { open: true, workbench: async () => ({ focus, guard: 'fixed' }) }, profile: { options: { host: 'example.invalid' } },
        sendInput: s => output.push(s) }
    const item = {command:'echo hello', cwd:'/test', uses:1, time:1, elapsed:1, code:0, output:()=>'<script>hello</script>'}
    const source = { ...tab, journal:{enabled:true,blocks:[item]} }
    const history = open('ssh-command-journal', {tab:source,tabs:[source]})
    try {
        await flush()
        const root = document.querySelector('ssh-command-journal')
        check(root.querySelector('.list strong')?.textContent === item.command, 'Command not visible')
        zone.run(() => root.querySelector('.list strong').click())
        await flush()
        check(root.querySelector('pre').textContent.includes('<script>') && !root.querySelector('script'), 'Output was not literal')
    } finally { history.close() }
    await flush()
    const reader = open('ssh-pane-reader', { tab: { ...tab, sshSession: { open: true,
        workbench: async () => ({ focus, captured: window.nodeRequire('buffer').Buffer.from('中文输出\n<svg onload=x>').toString('base64') }) } } })
    try {
        await flush()
        const root = document.querySelector('ssh-pane-reader')
        check(root.querySelector('textarea').value.includes('中文输出') && !root.querySelector('svg'), 'Unsafe or missing pane text')
        reader.componentInstance.query = '中文'
        click(root, '下一个')
        check(root.querySelector('textarea').selectionEnd === 2, 'Pane search failed')
    } finally { reader.close() }
    await flush()
    const logs = open('ssh-log-reader',{path:'/logs/a.log',live:()=>false})
    try {
        await flush()
        const ui = logs.componentInstance
        ui.data = window.nodeRequire('buffer').Buffer.from('at handler (src/app.ts:12:4)\n<svg onload=x>\nhttps://example.invalid/demo.ts:85')
        ui.render()
        await flush()
        const log = document.querySelector('ssh-log-reader .log')
        check(log.querySelectorAll('button').length === 1 && log.querySelector('button').textContent.includes('src/app.ts:12') &&
            !log.querySelector('svg') && ui.base === '/logs','Unsafe or missing log source link')
    } finally { logs.close() }
    await flush()
    const remote = open('ssh-remote-editor', { path: '/docs/demo.md', live: () => false })
    try {
        await flush()
        const ui = remote.componentInstance
        ui.mount({path:'/docs/demo.md', original:'old', text:'# Demo', line:1, eol:'\n', bom:false})
        await flush()
        const root = document.querySelector('ssh-remote-editor')
        check(root.querySelector('.cm-editor')?.textContent.includes('Demo'), 'CodeMirror did not mount')
        click(root, 'Markdown 预览')
        await flush()
        check(root.querySelector('article h1')?.textContent === 'Demo', 'Editor preview failed')
        click(root, '保存前比较')
        await flush()
        check(root.querySelector('.comparison .added') && root.querySelector('.comparison .removed'), 'Missing save diff: ' + JSON.stringify({error:ui.error, message:ui.message, changes:ui.diff, dom:root.querySelector('.comparison')?.outerHTML}).slice(0,1000))
        const conflict = {line:1,base:'old',local:'# Demo',remote:'remote'}
        ui.live = () => true
        ui.merge = {plan:{pieces:[conflict],conflicts:[conflict]},local:'# Demo',
            remote:{...ui.current,text:'remote',original:'remote',digest:'new',token:'new'}}
        await flush()
        click(root, '合入编辑区')
        check(ui.error.includes('冲突') && ui.current.original === 'old','Unresolved merge was accepted')
        click(root, '采用本地')
        click(root, '合入编辑区')
        await flush()
        check(!ui.merge && !ui.diff && ui.current.text === '# Demo' && ui.current.original === 'remote' && ui.current.token === 'new',
            'Merge did not update the comparison baseline')
        click(root, '保存前比较')
        await flush()
        check(root.querySelector('.comparison .removed')?.textContent.includes('remote'), 'Missing post-merge save review')
    } finally { remote.close() }
    await flush()
    const editor = open('ssh-composer', { tab })
    try {
        await flush()
        const root = document.querySelector('ssh-composer')
        check(root.querySelector('textarea').value === draft.slots[0], 'Lost multiline draft')
        click(root, '预览 Markdown')
        await flush()
        check(root.querySelector('strong')?.textContent === '第二行', 'Draft markdown failed')
        click(root, '继续编辑')
        await flush()
        focus = '123:$1:@1:%2:5'
        click(root, '仅插入')
        await flush()
        check(!output.length && root.querySelector('[role=alert]')?.textContent.includes('变化'), 'Stale pane accepted text')
    } finally { editor.close() }
    await flush()
    check(draft.slots[0].includes('第二行'), 'Editor discarded unsent draft')
}
