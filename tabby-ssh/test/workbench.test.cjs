// Run by the isolated Linux tmux CI jobs, not against user connections.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const ts = require('typescript')
const path = require('node:path')
const { test } = require('node:test')
function load (file, deps = {}) {
    const src = fs.readFileSync('tabby-ssh/src/' + file + '.ts', 'utf8')
    const js = ts.transpileModule(src, { compilerOptions: {
        target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS, experimentalDecorators: true,
    } }).outputText
    const exports = {}
    Function('exports', 'require', js)(exports, key => { assert(key in deps, key); return deps[key] })
    return exports
}
const { DraftBook } = load('session/drafts')
const ops = load('session/workbench')
const projects = load('session/projects')
const { fileRef, resolveFileRef, pathLinks, logReference } = load('session/pathLinks', { path })
const angular = { Component: () => () => {}, Injectable: () => () => {}, ViewChild: () => () => {} }
const { SSHComposerComponent } = load('components/sshComposer.component', {
    '@angular/core': angular, crypto: require('node:crypto'), '../session/workbench': ops, '../session/filePreview': {},
})
const { WorkbenchComponent } = load('components/workbench.component', {
    '@angular/core': angular, 'tabby-core': { ToolbarButtonProvider: class {}, SplitTabComponent: class {} },
    '../session/projects': projects, './sshTab.component': {}, '../session/workbench': ops, './projects.component': {}, './dualFiles.component': {}, './hostOverview.component': {},
})

test('journal targets only the opening session, requires explicit memo confirmation and never runs commands', async () => {
    const { CommandJournalComponent } = load('components/commandJournal.component', { '@angular/core':angular })
    const config = {store:{terminal:{commandMemo:[]}},save:async()=>{}}
    let response = 0
    const ui = new CommandJournalComponent({}, {disable(){},enable(){}}, {showMessageBox:async()=>({response})},config)
    const block = {command:'echo demo',project:'项目',cwd:'/srv',output:()=>'<span>'}
    const tab = {profile:{name:'work',options:{host:'server'}},session:{open:true},basket:new ops.ContextBasket(),
        journal:{enabled:true,blocks:[block]}}
    ui.tab = tab
    ui.tabs = [tab]
    ui.ngOnInit()
    ui.query = '项目 server /srv'
    ui.refresh()
    assert.equal(ui.rows.length,1)
    const item = ui.rows[0]
    ui.select(item)
    ui.collect(item,true)
    assert.equal(tab.basket.clips[0].text,'<span>')
    await ui.memo(item)
    assert.equal(config.store.terminal.commandMemo.length,0)
    response = 1
    await ui.memo(item)
    assert.equal(config.store.terminal.commandMemo[0].enter,false)
    tab.session = {open:true}
    ui.collect(item,false)
    assert.equal(tab.basket.clips.length,1)
    assert.match(ui.message,/连接已变化/)
    ui.ngOnDestroy()
})

test('host overview is manual, bounded, deduplicated and ignores stale responses', async () => {
    global.document = {hidden:false}
    const tabs = Array.from({length:6},(_,i) => ({session:{open:true}, sshSession:{open:true,ssh:{i}}, profile:{options:{}}, hasFocus:i === 0}))
    tabs[1].sshSession = tabs[0].sshSession
    let busy = 0, peak = 0, calls = 0
    const { HostOverviewComponent } = load('components/hostOverview.component', {
        '@angular/core':angular, './dualFiles.component':{sshTabs:()=>tabs},
        '../session/remoteFiles':{readHostSample:async client=>{
            calls++
            peak = Math.max(peak,++busy)
            await new Promise(ok => setTimeout(ok,10))
            busy--
            if (client.i === 2) { tabs[2].sshSession = null }
            return {cpu:12}
        }},
    })
    const ui = new HostOverviewComponent({}, {}, {disable(){},enable(){}})
    ui.ngOnInit()
    assert.equal(calls,0)
    assert.equal(ui.hosts.length,5)
    await ui.refresh()
    assert.equal(calls,1)
    ui.selectAll(true)
    await ui.refresh()
    assert.equal(peak,3)
    assert.equal(calls,6)
    assert.equal(ui.hosts[1].sample,undefined)
    document.hidden = true
    await ui.refresh()
    assert.equal(calls,6)
    ui.ngOnDestroy()
    delete global.document
})

test('Bash and Zsh explicit reports reach a real xterm; reject sensitive, stale and fullscreen blocks', async () => {
    const { Terminal } = require('@xterm/headless')
    const { execFileSync } = require('node:child_process')
    const { CommandJournal } = load('session/commandJournal')
    const journal = new CommandJournal()
    const term = new Terminal({allowProposedApi:true,cols:38,rows:8,scrollback:30})
    const write = s => new Promise(resolve => term.write(s,resolve))
    term.parser.registerOscHandler(633,data => { journal.feed(data,term,'demo'); return false })
    term.buffer.onBufferChange(() => journal.interrupt())
    const frame = s => '\x1b]633;' + s + '\x07'
    const report = cmd => frame('C') + frame('E;' + cmd) + 'test\r\n' + frame('D;0')
    await write(report('echo hidden'))
    assert.equal(journal.blocks.length,0)
    journal.enabled = true
    for (const shell of ['bash','zsh']) {
        const bytes = execFileSync('script',['-qec',shell + " -c 'source contrib/tabby-command.sh; tby echo 你好-" + shell + "'",'/dev/null'],
            {env:{...process.env,TMUX:''}})
        await write(bytes)
        const first = journal.blocks[0]
        assert.equal(first.command,'echo 你好-' + shell)
        assert.equal(first.output(),'你好-' + shell + '\n')
        assert.equal(first.cwd,process.cwd())
    }
    await write(report('TOKEN=secret echo private') + report('echo\\x0auname') + report(' ignored'))
    await write('\x1b[?1049h' + report('full') + '\x1b[?1049l')
    assert.equal(journal.blocks.length,2)
    await write(report('echo test') + report('echo test'))
    assert.equal(journal.blocks[0].uses,2)
    assert.equal(journal.blocks[0].output(),'test\n')
    await write('gone\r\n'.repeat(80))
    assert.throws(() => journal.blocks[0].output(), /缓冲区/)
    journal.clear()
    assert.equal(journal.blocks.length,0)
    term.dispose()
})

test('context basket bounds and separates chips, supports path-only export and literal fences', () => {
    const basket = new ops.ContextBasket()
    basket.add('/docs/a.txt','/docs/a.txt','/docs/a.txt')
    basket.add('/docs/a.txt','/docs/a.txt','/docs/a.txt')
    basket.add('example','a\n~~~\nb')
    assert.equal(basket.clips.length,2)
    assert.equal(basket.format(true),'/docs/a.txt')
    assert.match(basket.format(),/~~~~\na\n~~~\nb\n~~~~/)
    basket.clips[1].picked=false
    assert.equal(basket.format(),'/docs/a.txt')
    assert.throws(() => basket.add('ctl','a\u001b'))
    assert.throws(() => basket.add('large','x'.repeat(60001)))
})

test('pending tasks support snoozing, bounded events, no false completion and explicit reads', () => {
    const box = new ops.TaskInbox()
    box.record('所在窗口已安静 60 秒（非完成信号）', 1)
    assert.equal(box.pending(2), false)
    box.record('疑似等待确认', 3)
    assert.equal(box.pending(4), true)
    box.snooze(5)
    assert.equal(box.pending(300004), false)
    assert.equal(box.pending(300005), true)
    for (let i = 0; i < 50; i++) box.record('note' + i)
    assert.equal(box.events.length, 32)
    box.mark(false)
    assert.equal(box.pending(), false)
})

test('recent order crosses hosts; task navigation only acknowledges the selected watch', async () => {
    const sources = [1,2].map(i => {
        const pane = { id: String(i), index: '12.0', window: 'job', command: 'codex', session: 'dev', path: '/test', active: true }
        const inbox = new ops.TaskInbox()
        inbox.record('alert')
        return { title: 'host' + i, panes: [pane], tab: { paneVisits: new Map([[pane.id, i]]),
            title: '', watches: new Map([[pane.id, { inbox }]]), revealTerminal () {}, recordVisit () {} } }
    })
    let focused
    const ui = new WorkbenchComponent({ close () {} }, { tabs: sources.map(s => s.tab), selectTab: s => { focused = s } }, {}, {}, {}, {})
    ui.stopCycling = () => {}
    ui.sources = sources
    ui.view = 'recent'
    ui.rebuild()
    assert.equal(ui.rows[0].source, sources[1])
    ui.view = 'tasks'
    ui.onlyPending = true
    ui.rebuild()
    await ui.choose(ui.rows[0])
    ui.rebuild()
    assert.equal(focused, sources[0].tab)
    assert.equal(ui.rows.length, 1)
    assert.equal(ui.rows[0].source, sources[1])
})

test('two-pane scheduler yields capacity only at safe boundaries, then requeues fairly', async () => {
    const { enqueue, DualFilesComponent } = load('components/dualFiles.component', {
        '../session/projects': projects, '../session/directoryDiff': {}, '@angular/core': angular, path, './sshTab.component': {}, 'tabby-core': {}, '../session/tabTransfer': {},
    })
    const ui = new DualFilesComponent()
    ui.setLimits(2,1)
    const changes = ['a','a/b','a/b/file','abc'].map((name,i)=>({kind:'新增',name,source:{isDirectory:i<2},selected:true}))
    ui.changes = changes
    ui.selectChange(changes[0],false)
    assert.deepEqual(changes.map(c=>c.selected),[false,false,false,true])
    ui.selectChange(changes[2],true)
    assert(changes.every(c=>c.selected))
    ui.changes = Array(100).fill(changes[0])
    assert.equal(ui.pages,1)
    const side = {files: Array.from({length:5000},(_,i)=>i),visible:[]}
    ui.windowFiles(side, {scrollTop:199600, clientHeight:400})
    assert.ok(side.visible.length <= 60)
    assert.equal(side.visible.at(-1), 4999)
    function task () { return { setStatus () {}, setAction () {}, enablePause () {}, isCancelled: () => false } }
    const events = [], a = task(), b = task(), c = task()
    let resume, finish
    const pause = new Promise(r => { resume = r })
    const transfer = new Promise(r => { finish = r })
    const one = enqueue(a, ['A'], async () => { events.push('A'); await a.yieldSlot(pause); events.push('resumed') })
    const two = enqueue(b, ['A'], async () => { events.push('B'); await transfer })
    const three = enqueue(c, ['C'], async () => { events.push('C') })
    await new Promise(r => setImmediate(r))
    assert.deepEqual(events, ['A','C','B'])
    resume()
    await new Promise(r => setImmediate(r))
    assert.equal(events.length, 3)
    finish()
    await Promise.all([one,two,three])
    assert.equal(events[3], 'resumed')
})

test('color shortcuts switch only the active local slot, validate imported presets and roll back failed writes', async () => {
    const themes = load('../../tabby-terminal/src/tmuxThemes', {
        '../../contrib/tmux-presets/themes.json': require('../../contrib/tmux-presets/themes.json'),
    })
    const { ThemeShortcuts } = load('components/themePicker.component', {
        '@angular/core': angular, 'tabby-core': { ToolbarButtonProvider: class {} }, 'tabby-terminal': themes,
        '../session/shortcutPlans': load('session/shortcutPlans'),
    })
    const dark = { name: 'night' }, light = { name: 'day' }
    const terminal = { colorScheme: dark, lightColorScheme: light }
    const ssh = { colorPresets: ['unknown', null, 'paper'], tmuxAppearance: { theme: 'original' } }
    const config = { store: { terminal, ssh, appearance: { colorSchemeMode: 'auto' } }, save: async () => {} }
    let key, blocked = true
    const ui = new ThemeShortcuts(config, { getTheme: () => 'light' }, { hasOpenModals: () => blocked },
        { notice () {}, error () {} }, { hotkey$: { subscribe: fn => { key = fn } } })
    assert.deepEqual(ui.presets.map(t => t.id), ['clear', 'nord', 'paper'])
    key('ssh-color-1')
    assert.equal(terminal.lightColorScheme, light)
    await ui.pin(0, themes.tmuxThemes[0])
    assert.equal(terminal.lightColorScheme, light)
    blocked = false
    key('ssh-color-1')
    await Promise.resolve()
    assert.equal(terminal.lightColorScheme.name, 'tmux · DBDS Classic')
    assert.equal(terminal.colorScheme, dark)
    assert.equal(ssh.tmuxAppearance.theme, 'original')
    assert.ok(ui.canUndo)
    await ui.apply(null)
    assert.equal(terminal.lightColorScheme, light)
    config.save = async () => { throw Error('disk full') }
    assert.equal(await ui.apply(ui.presets[1]), false)
    assert.equal(terminal.lightColorScheme, light)
    await ui.pin(0, ui.presets[2])
    assert.equal(ui.presets[0].id, 'classic')
    assert.equal(ui.canUndo, false)
})

test('source paths, line numbers and wide terminal cells do not capture URLs', () => {
    assert.equal(fileRef('报告.PDF').path, '报告.PDF')
    assert.equal(fileRef('https://example.net/report.pdf'), null)
    const cells = ['中', '', '文', '', ...' src/a.ts:128:3 https://example.net/test.md "/tmp/示例 1.md"']
    const links = pathLinks({ length: cells.length, getCell: x => ({ getChars: () => cells[x], getWidth: () => cells[x] ? 1 : 0 }) })
    assert.equal(links.length, 2)
    assert.equal(links[0].start, 6)
    assert.equal(links[0].end, 5 + 'src/a.ts:128:3'.length)
    assert.equal(links[0].ref.line, 128)
    assert.equal(resolveFileRef(links[0].ref, '/work'), '/work/src/a.ts')
    assert.equal(resolveFileRef(links[1].ref, null), '/tmp/示例 1.md')
    assert.throws(() => resolveFileRef(fileRef('src/a.ts'), null))
    for (const raw of ['https://x/a.md', 'file:///etc/a.txt', 'host:/a.md', 'www.example.net/a.md', '//server/x.md', '\x1b/tmp/x.md']) {
        assert.equal(fileRef(raw), null)
    }
})

test('compose preserves IME text, never inserts unprotected newlines or controls', () => {
    assert.equal(ops.composeInput('中文\r\nhello', false, true), '\x1b[200~中文\nhello\x1b[201~')
    assert.equal(ops.composeInput('pwd', true, false), 'pwd\r')
    assert.equal(ops.composeInput('pwd', false, false), 'pwd')
    for (const s of ['a\rb', 'a\nb', 'a\tb', '\x1b[201~', '\x00', 'x'.repeat(65537)]) {
        assert.throws(() => ops.composeInput(s, false, false))
    }
})

test('composer does not send to a switched pane, read-only tab or replacement session', async () => {
    global.document = { hasFocus: () => true }
    let current = '42:$1:@2:%3:4'
    const sent = []
    let guard = 'foreground'
    const ssh = { open: true, workbench: async () => ({ focus: current, guard }) }
    const tab = { drafts: new DraftBook(), hasFocus: true, terminalInputEnabled: true, profile: { options: {} },
        session: { shell: {}, open: true }, sshSession: ssh, sendInput: s => sent.push(s) }
    const create = () => new SSHComposerComponent({ close () {} }, {}, { disable () {}, enable () {} }, { store: { terminal: {} } })
    let ui = create()
    ui.tab = tab
    await ui.ngOnInit()
    ui.text = '你好'
    ui.switchSlot(1)
    assert.equal(ui.text, '')
    ui.text = '草稿2'
    ui.switchSlot(0)
    assert.equal(ui.text,'你好')
    ui.composing = true; await ui.send(false); ui.composing = false
    const original = current
    current = '42:$1:@2:%9:10'; await ui.send(false)
    current = original; guard = 'changed'; await ui.send(false); guard = 'foreground'
    current = original; tab.terminalInputEnabled = false; await ui.send(false)
    tab.terminalInputEnabled = true; tab.session = { shell: {}, open: true }; await ui.send(false)
    assert.equal(sent.length, 0)
    ui.ngOnDestroy()
    assert.equal(ui.page.slots[0], '你好')
    guard = 'different:fg:program'
    ui = create()
    ui.tab = tab
    await ui.ngOnInit()
    assert.equal(ui.text,'你好')
    await ui.send(false)
    assert.deepEqual(sent, ['你好'])
    ui.ngOnDestroy()
    ui = create()
    ui.tab = tab
    await ui.ngOnInit()
    assert.equal(ui.text,'')
    assert.equal(ui.page.versions[0],'你好')
    ui.clearVersions()
    ui.ngOnDestroy()
    assert.equal(ui.page.versions.length,0)
    assert.equal(ui.page.slots[1],'草稿2')
    current = '42:$1:@2:%9:10'
    const other = new SSHComposerComponent({ close () {} }, {}, { disable () {}, enable () {} }, { store: { terminal: {} } })
    other.tab = tab
    await other.ngOnInit()
    assert.equal(other.text,'')
    assert.notEqual(other.page,ui.page)
    other.ngOnDestroy()
    delete global.document
})

test('search combines host, pane and path, tasks show quiet not success and stale requests fail closed', async () => {
    const p = { id: '42:$1:@2:%3:4', session: 'build', index: '10.0', path: '/srv/client', command: 'mg:codex', title: '', window: 'dev' }
    const tab = { watches: new Map(), title: 'work', session: { open: true, shell: {} }, sshSession: { open: true } }
    const s = { tab, session: tab.session, ssh: tab.sshSession, title: 'VPS-01', panes: [p], path: '', message: '' }
    const ui = new WorkbenchComponent({}, { tabs: [tab] }, {}, {}, {}, {})
    ui.sources = [s]
    ui.query = 'vps 10 codeX client'; ui.rebuild()
    assert.equal(ui.rows.length, 1)
    assert.equal(ui.rows[0].pane, p)
    ui.view = 'tasks'; ui.query = ''; ui.rebuild()
    assert.equal(ui.rows.length, 1)
    assert.match(ops.taskLabel({ activity: 50 }, 110), /静默/)
    tab.readOnly = true
    await assert.rejects(ui.request(s, 'kill-pane', p.id), /只读/)
    tab.readOnly = false; tab.session = { open: true, shell: {} }
    await assert.rejects(ui.request(s, 'jump', p.id), /连接/)
})

test('merge keeps independent edits, deletions, EOF and unresolved overlaps distinct', () => {
    const key = 'diff/lib/diff/line.js'
    const {mergeText, resolveMerge} = load('session/mergeText', {[key]:require(key)})
    const merge = (...a) => resolveMerge(mergeText(...a))
    assert.equal(merge('a\nb\nc\n','A\nb\nc\n','a\nb\nC'),'A\nb\nC')
    assert.equal(merge('a\nb\n','b\n','a\nb\nc\n'),'b\nc\n')
    assert.equal(merge('a','x','x'),'x')
    assert.equal(merge('a\nb\nc','new\na\nb\nc','a\nB\nc'),'new\na\nB\nc')
    const m = mergeText('one\n2\n3\n','x\n2\nX\n','y\n2\nY\n')
    assert.equal(m.conflicts.length,2)
    assert.throws(()=>resolveMerge(m),/冲突/)
    m.conflicts[0].choice = 'remote'
    m.conflicts[1].choice = 'local'
    assert.equal(resolveMerge(m),'y\n2\nX\n')
    const samePoint = mergeText('a\n','x\na\n','y\na\n')
    samePoint.conflicts[0].choice = 'base'
    assert.equal(resolveMerge(samePoint),'a\n')
})
test('logs recognize line references but do not follow URLs or unnumbered text', () => {
    assert.deepEqual(logReference('at app (src/x.ts:12:4)'),{path:'src/x.ts',line:12})
    assert.deepEqual(logReference('  File "/srv/a b.py", line 7, in test'),{path:'/srv/a b.py',line:7})
    for (const text of ['https://test.invalid/app.ts:3','no line app.py','src/x.ts:0','$(rm).js:3','file:///a.py:5']) {
        assert.equal(logReference(text),null,text)
    }
})

test('favorites refresh only the bound login, never jump to a reused index, and project search scopes documents', async () => {
    const p = {id:'45:$1:@2:%5:6',session:'work',index:'11.0',window:'job',command:'codex',path:'/x',active:false}
    let listed = 0, current = [p]
    const ssh = {open:true,authUsername:'me',serverFingerprint:'fp',panelSnapshot:async()=>{listed++;return {panes:current,path:'/x'}}}
    const tab = {profile:{id:'p',options:{host:'server',user:'me',password:'private'}},session:{open:true,shell:{}},
        sshSession:ssh,tmuxSocketPath:'',tmuxExecutablePath:'',watches:new Map(),filePanel:{documents:[{file:{fullPath:'/open.md'}}]}}
    const s = {tab,ssh,session:tab.session,socket:'',exe:'',panes:[p],title:'host'}
    const cfg = {store:{ssh:{paneSlots:[]},profiles:[]},save:async()=>{}}
    const ui = new WorkbenchComponent({}, {tabs:[tab]},cfg,{},{},{})
    ui.sources=[s]; ui.view='tree'; ui.slotVersion='[]'; ui.stopCycling=()=>{}
    ui.rebuild()
    await ui.storeSlot(ui.rows[0])
    assert.equal(ui.slots.length,1)
    assert(!JSON.stringify(ui.slots).includes('private'))
    ssh.authUsername='other'
    await ui.jumpSlot()
    assert.equal(listed,0)
    ssh.authUsername='me'
    current=[{...p,id:'45:$1:@2:%5:99'}]
    await ui.jumpSlot()
    assert.equal(listed,1)
    assert(!ui.pending)
    current=[p]
    await ui.jumpSlot()
    assert.equal(ui.pending.action,'jump')
    ui.pending=undefined
    ui.view='project'
    ui.project={memos:['compile'],entries:[{profile:'p',endpoint:projects.endpoint(tab.profile.options),user:'me',fingerprint:'fp',docs:[{path:'/saved.md'}]}]}
    ui.query='host md'; ui.rebuild()
    assert.deepEqual(ui.rows.map(r=>r.doc),['/saved.md','/open.md'])
    ui.query='compile'; ui.rebuild()
    assert.equal(ui.rows[0].memo,'compile')
    ssh.serverFingerprint='other'
    ui.rebuild()
    assert.equal(ui.rows.length,0)
})

test('sync plans require both hosts, stage directories atomically and compare without writing', async () => {
    class SSH {}
    const cfg = {store:{ssh:{syncPlans:[]}},save:async()=>{}}
    let fail=false, scans=0
    const app={tabs:['a','b'].map(host=>Object.assign(new SSH(),{profile:{id:host,options:{host,password:'private'}},
        sftpPath:'/'+host,session:{open:true},sshSession:{open:true,serverFingerprint:host,authUsername:'me',openSFTP:async()=>({
            readdir:async()=>{if(fail && host==='b')throw Error('cannot read');return []},
        })}}))}
    const {DualFilesComponent} = load('components/dualFiles.component',{
        '../session/projects':projects,'../session/directoryDiff':{defaultExclusions:'.git',compareTrees:async()=>{scans++;return []}},
        '@angular/core':angular,path,'./sshTab.component':{SSHTabComponent:SSH},'tabby-core':{SplitTabComponent:class{}},'../session/tabTransfer':{},
    })
    const ui = new DualFilesComponent({},app,{}, {disable(){},enable(){}},cfg)
    ui.ngOnInit(); await new Promise(resolve=>setImmediate(resolve))
    ui.planName='daily'; await ui.savePlan()
    assert.equal(ui.plans.length,1)
    assert(!JSON.stringify(ui.plans).includes('private'))
    assert.throws(()=>projects.checkedPlans([...ui.plans,...ui.plans]))
    await ui.load(ui.sides[0],'/other')
    fail=true;await ui.loadPlan()
    assert.equal(ui.sides[0].path,'/other')
    assert.equal(scans,0)
    fail=false;await ui.loadPlan()
    assert.equal(ui.sides[0].path,'/a')
    assert.equal(scans,1)
    app.tabs[1].sshSession.authUsername='other'
    await ui.loadPlan()
    assert.equal(scans,1)
    await ui.savePlan(true)
    assert.equal(ui.plans.length,0)
    ui.ngOnDestroy()
})

test('split geometry validates a bounded tree with each terminal exactly once', () => {
    const {checkedGeometry} = load('session/projects')
    const pair = {orientation:'v',children:[0,1],ratios:[.3,.7]}
    assert.deepEqual(checkedGeometry([pair,2],3),[pair,2])
    for (const bad of [[pair,1],[pair],[{...pair,ratios:[0,1]},2],[0,2,4],[{...pair,orientation:'x'},2]]) {
        assert.throws(() => checkedGeometry(bad,3))
    }
})

test('only whitelisted, bounded workspace data is portable; invalid targets are rejected', () => {
    const { projectEntry, checkedProjects } = load('session/projects')
    const entry = { profile: 'a', endpoint: '["host",22,"name"]', layout: 'split', share: 999, folder: '/docs',
        docs: [{ path: '/docs/a.md', pinned: true, password: 'omit' }], active: '/docs/a.md',
        password: 'omit', executable: '/tmp/no', pane: 'invalid', highlight: 'url(unsafe)' }
    const clean = projectEntry(entry)
    assert.equal(clean.share, 80)
    assert.equal(clean.pane, '')
    assert.equal(clean.highlight, null)
    assert.equal(clean.active, '/docs/a.md')
    assert.doesNotMatch(JSON.stringify(clean), /omit|executable|password/)
    assert.throws(() => projectEntry({ ...entry, folder: 'relative' }))
    assert.throws(() => projectEntry({ ...entry, docs: [{ path: 'https://example.org' }] }))
    assert.throws(() => checkedProjects([{ name: 'a', color: '#222222', entries: Array(33).fill(entry) }]))
})

test('shortcut plans protect tmux, memo and multistroke bindings', () => {
    const { keyConflicts, captureKeys, keyPlans, baseKeys } = load('session/shortcutPlans')
    const config = { ...baseKeys, custom: ['Ctrl-K'], profile: { a: ['Ctrl-B'] } }
    assert.equal(captureKeys(config).custom, undefined)
    const legacy = {...config}
    delete legacy['ssh-journal']
    assert.deepEqual(captureKeys(legacy,{...config,'ssh-journal':['F7']})['ssh-journal'],['F7'])
    assert.deepEqual(keyConflicts(baseKeys, [], baseKeys), [])
    const issues = keyConflicts(config, [{ shortcut: 'Ctrl-Alt-R' }], keyPlans['VS Code 风格']).join(' ')
    assert.match(issues, /tmux/)
    assert.match(issues, /备忘录/)
    assert.match(issues, /ctrl-k/)
    assert.throws(() => captureKeys({ ...config, 'ssh-jump': [null] }))
})

test('two-pane copy binds both live sessions and never writes after cancellation or target replacement', async () => {
    class SSH {}
    const app = { tabs: [] }
    let writes = 0, confirms = 0, response = 0, replace = false
    const file = { fullPath: '/docs/a.md', name: 'a.md', isRegular: true, isDirectory: false, modified: new Date(), size: 4 }
    const { DualFilesComponent } = load('components/dualFiles.component', {
        '../session/projects': projects, '../session/directoryDiff': {}, '@angular/core': angular, path, './sshTab.component': { SSHTabComponent: SSH },
        'tabby-core': { SplitTabComponent: class {}, FileTransfer: { during: async (task, name, fn) => fn() } },
        '../session/tabTransfer': { TabFileTransfer: class { isCancelled () { return false } enablePause () {} setStatus () {} async run (a,b,path) { assert.equal(path, '/out/a.md'); writes++ } } },
    })
    for (const [host, folder] of [['one', '/docs'], ['two', '/out']]) {
        const sftp = { readdir: async () => host === 'one' ? [file] : [], stat: async () => file }
        app.tabs.push(Object.assign(new SSH(), { profile: { options: { host } }, session: { open: true }, sftpPath: folder,
            sshSession: { open: true, openSFTP: async () => sftp } }))
    }
    const ui = new DualFilesComponent({}, app, { registerFileTransfer () {}, showMessageBox: async () => {
        confirms++
        if (replace) { app.tabs[1].session = { open: true } }
        return { response }
    } }, { disable () {}, enable () {} })
    ui.ngOnInit()
    await new Promise(resolve => setImmediate(resolve))
    await ui.copy(ui.sides[0], file)
    assert.equal(writes, 0)
    response = 1
    await ui.copy(ui.sides[0], file)
    assert.equal(writes, 1)
    replace = true
    await ui.copy(ui.sides[0], file)
    assert.equal(confirms, 3)
    assert.equal(writes, 1)
    ui.ngOnDestroy()
})

test('hotkeys consume the first stroke, exact chord and first single shortcut; no stale or cross-target chords', t => {
    const rx = require('rxjs')
    global.document = { querySelectorAll: () => [] }
    t.after(() => { delete global.document })
    const { HotkeysService } = load('../../tabby-core/src/services/hotkeys.service', {
        '@angular/core': { ...angular, Inject: () => () => {}, EventEmitter: class extends rx.Subject { emit (v) { this.next(v) } } }, rxjs: rx,
        '../api/hotkeyProvider': {}, '../api/hostApp': {}, util: require('util'),
        './hotkeys.util': load('../../tabby-core/src/services/hotkeys.util'),
    })
    const keys = new HotkeysService({ run: fn => fn() }, { ready$: rx.NEVER, store: { hotkeys: {
        project: [['Ctrl-K', 'Ctrl-W']], pdf: ['Ctrl-Alt-R'],
    } } }, [], {})
    const seen = []
    keys.unfilteredHotkey$.subscribe(k => seen.push(k))
    let tick = 0
    const field = {}
    function stroke (key, target = field) {
        const event = { key, code: 'Key' + key, ctrlKey: true, altKey: key === 'R', target, timeStamp: ++tick }
        keys.pushKeyEvent('keydown', event)
        const held = keys.matchActiveHotkey(true)
        keys.pushKeyEvent('keyup', { ...event, timeStamp: ++tick })
        return held
    }
    assert.equal(stroke('R'), 'pdf')
    assert.equal(stroke('K'), 'project')
    assert.equal(stroke('W'), 'project')
    stroke('K'); stroke('A'); assert.equal(stroke('W'), null)
    stroke('K'); assert.equal(stroke('W', {}), null)
    stroke('K'); keys.lastKeystrokes.at(-1).time -= 3000
    assert.equal(stroke('W'), null)
    assert.deepEqual(seen, ['pdf', 'project'])
})

test('split snapshot round trip creates fresh leaves only after consent and restores focus', async () => {
    const sessions = load('session/projects')
    class SSH {}
    class SplitContainer {}
    class SplitTabComponent {
        async add(root) { this.root = root; root.children.forEach(tab => { tab.parent = this }) }
        layout () {}
        getAllTabs () { return this.root.children }
        focus (tab) { this.active = tab }
    }
    const { ProjectsComponent } = load('components/projects.component', {
        '@angular/core': angular, 'tabby-core': { SplitContainer, SplitTabComponent },
        './dualFiles.component': { sshTabs: app => app.tabs.flatMap(t => t.getAllTabs()) },
        './sshTab.component': { SSHTabComponent: SSH }, '../session/projects': sessions, 'tabby-terminal': { tmuxThemes: [] },
    })
    const profile = { id:'a',type:'ssh',options:{host:'host',user:'tester'} }
    const old = new SplitTabComponent()
    await old.add(Object.assign(new SplitContainer(),{children:[false,true].map(hasFocus => ({
        profile,hasFocus,layout:'split',lastSplit:'split',terminalShares:{split:50},sftpPath:'/demo',
        filePanel:{documents:[{file:{fullPath:'/a.md',readerOffset:232}}]},
    })),orientation:'v',ratios:[.25,.75]}))
    const app = {tabs:[old], addTabRaw(t){this.tabs.push(t)}, setTabHighlight(){},selectTab(t){this.active=t}}
    const cfg = {store:{terminal:{},ssh:{projects:[]},profiles:[profile]},save:async()=>{}}
    let response = 0
    const ui = new ProjectsComponent({}, app, cfg,{disable(){}},{
        getConfigProxyForProfile:p=>p,newTabParametersForProfile:async profile=>({type:SSH,inputs:{profile}}),
    },{showMessageBox:async()=>({response})},{create:params=>Object.assign(new params.type(),params.inputs)})
    ui.ngOnInit()
    ui.name = 'Snapshot'
    await ui.save()
    assert.equal(ui.error,'')
    const saved = sessions.checkedProjects(JSON.parse(JSON.stringify(cfg.store.ssh.projects)))[0]
    await ui.openSnapshot(saved)
    assert.equal(app.tabs.length,1)
    response = 1
    await ui.openSnapshot(saved)
    assert.equal(ui.error,'')
    assert.equal(app.tabs.length,2)
    assert.deepEqual(app.active.root.ratios,[.25,.75])
    assert.equal(app.active.active,app.active.getAllTabs()[1])
    assert.equal(app.active.active.pendingProject.docs[0].scroll,232)
    assert.equal(old.getAllTabs()[0].parent,old)
    profile.options.host = 'other'
    await ui.openSnapshot(saved)
    assert.equal(app.tabs.length,2)
})

test('project round trip reuses saved profiles without persisting their secrets or applying canceled changes', async () => {
    const sessions = load('session/projects')
    const { ProjectsComponent } = load('components/projects.component', {
        '@angular/core': angular, 'tabby-core': { SplitContainer:class {}, SplitTabComponent:class {} }, './dualFiles.component': { sshTabs: app => app.tabs },
        './sshTab.component': { SSHTabComponent: class {} }, '../session/projects': sessions,
        'tabby-terminal': { tmuxThemes: [{ id: 'clear' }], tmuxTerminalScheme: t => t.id },
    })
    const profile = { id: 'a', name: 'First', type: 'ssh', options: { host: 'test', user: 'demo', password: 'not-portable' } }
    const config = { store: { profiles: [profile], terminal: { commandMemo: [{ kind: 'command', title: 'Memo', value: 'not-portable' }] },
        ssh: { projects: [] } }, save: async () => {} }
    let restored, response = 0
    const tab = { profile, session: { open: true }, sshSession: { authUsername: 'demo', serverFingerprint: 'identity' },
        layout: 'stacked', terminalShares: { stacked: 55 }, lastSplit: 'stacked', sftpPath: '/project',
        filePanel: { documents: [{ file: { fullPath: '/project/a.md' }, pinned: true }] },
        restoreProject: async view => { restored = view }, configure () {} }
    const app = { tabs: [tab], setTabHighlight () {}, moveTabToIndex () {} }
    const ui = new ProjectsComponent({}, app, config, { disable () {}, enable () {} }, { getConfigProxyForProfile: p => p },
        { showMessageBox: async () => ({ response }) })
    ui.ngOnInit()
    ui.name = 'Dev'; ui.theme = 'clear'; ui.memos[0] = 'Memo'
    await ui.save()
    assert.equal(ui.error, '')
    assert.doesNotMatch(JSON.stringify(config.store.ssh.projects), /not-portable/)
    const saved = ui.projects[0]
    await ui.restore(saved)
    assert.equal(restored, undefined)
    assert.deepEqual(app.tabs, [tab])
    response = 1
    await ui.restore(saved)
    assert.equal(ui.error, '')
    assert.equal(restored.share, 55)
    assert.equal(restored.docs[0].pinned, true)
    assert.equal(tab.projectMemos[0], 'Memo')
    assert.equal(tab.terminalSchemeOverride, 'clear')
    ui.edit(saved)
    app.tabs = []
    ui.refresh()
    ui.name = 'Renamed'
    await ui.save()
    assert.equal(ui.projects[0].entries.length, 1)
    assert.equal(ui.projects[0].entries[0].docs[0].pinned, true)
    await ui.undo()
    assert.equal(ui.projects[0].name, 'Dev')
    app.tabs = [tab]
    profile.options.host = 'other'
    await ui.restore(saved)
    assert.match(ui.error, /目标变化/)
    ui.ngOnDestroy()
})
