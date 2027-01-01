import { Component, ElementRef, Injectable, OnDestroy } from '@angular/core'
import { NgbActiveModal, NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { AppService, ConfigService, HotkeysService, ProfilesService, SplitTabComponent, ToolbarButton, ToolbarButtonProvider } from 'tabby-core'
import { SSHTabComponent } from './sshTab.component'
import { ProjectsComponent } from './projects.component'
import { HostOverviewComponent } from './hostOverview.component'
import { DualFilesComponent } from './dualFiles.component'
import { taskLabel, workMatches, WorkAction, WorkPane } from '../session/workbench'

import { checkedProjects, checkedSlots, connectionKey, endpoint, PaneSlot, Project, ProjectEntry } from '../session/projects'

type View = 'jump'|'tree'|'tasks'|'recent'|'project'
interface Source {
    tab: SSHTabComponent
    title: string
    session: SSHTabComponent['session']
    ssh: SSHTabComponent['sshSession']
    socket: string
    exe: string
    panes: WorkPane[]
    path: string
    message: string
    cached?: boolean
}
interface Row {
    source?: Source
    profile?: string
    doc?: string
    memo?: string
    offline?: boolean
    title: string
    detail: string
    pane?: WorkPane
    sessionHeader?: boolean
    windowHeader?: boolean
}

@Injectable()
export class WorkbenchToolbar extends ToolbarButtonProvider {
    constructor (private dialogs: NgbModal, hotkeys: HotkeysService, private config: ConfigService, private app: AppService) {
        super()
        hotkeys.hotkey$.subscribe(id => {
            if (/^ssh-pane-slot-[1-9]$/.test(id)) {
                queueMicrotask(() => this.open('tree',id))
                return
            }
            if (id === 'ssh-recent' || id === 'ssh-next-task') {
                queueMicrotask(() => this.open(id === 'ssh-recent' ? 'recent' : 'tasks', id))
                return
            }
            if (id === 'ssh-projects' || id === 'ssh-dual' || id === 'ssh-hosts') {
                queueMicrotask(() => this.tool(id))
                return
            }
            const view = id === 'ssh-project-search' ? 'project' : id === 'ssh-jump' ? 'jump' : id === 'ssh-tmux-tree' ? 'tree' : id === 'ssh-tasks' ? 'tasks' : null
            // xterm must finish consuming the hotkey before the modal disables it.
            if (view) { queueMicrotask(() => this.open(view)) }
        })
    }

    provide (): ToolbarButton[] {
        return [{
            weight: 8, title: 'SSH 工作台 · 跳转 / 项目 / 双栏文件 / tmux / AI 任务',
            icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2" y="3" width="20" height="16" rx="2"/><path d="M12 3v16M12 11h10M5 8l3 3-3 3M8 22h8"/></svg>',
            badge: () => {
                let count = 0
                for (const root of this.app.tabs) {
                    for (const tab of root instanceof SplitTabComponent ? root.getAllTabs() : [root]) {
                        if (tab instanceof SSHTabComponent) {
                            for (const w of tab.watches.values()) { if (w.inbox.pending()) { count++ } }
                        }
                    }
                }
                return count
            },
            click: () => this.open('jump'),
        }]
    }

    tool (id: string): void {
        if (this.dialogs.hasOpenModals()) { return }
        this.dialogs.open(id === 'ssh-projects' ? ProjectsComponent : id === 'ssh-hosts' ? HostOverviewComponent : DualFilesComponent, { size: 'xl' })
    }

    open (view: View, shortcut = ''): void {
        if (this.dialogs.hasOpenModals()) { return }
        const ref = this.dialogs.open(WorkbenchComponent, { size: 'lg' })
        ref.closed.subscribe(id => {
            if (id?.projectTab) {
                ref.hidden.subscribe(() => {
                    const t: SSHTabComponent = id.projectTab
                    if (t.session !== id.session || t.sshSession !== id.ssh || !t.session?.open || !t.sshSession?.open) { return }
                    this.app.selectTab(t.parent ?? t)
                    t.revealTerminal()
                    if (id.doc) { void t.readFileLink({path:id.doc}) }
                    else if (id.memo) { t.openComposer(id.memo) }
                })
            }
            if (id?.reader) {
                ref.hidden.subscribe(() => {
                    if (id.reader.session === id.session) { id.reader.openPaneReader(id.pane) }
                })
            }
            if (id === 'ssh-projects' || id === 'ssh-dual' || id === 'ssh-hosts') { ref.hidden.subscribe(() => this.tool(id)) }
        })
        ref.componentInstance.shortcut = shortcut
        ref.componentInstance.view = view
        ref.componentInstance.queryRemote = this.config.store.ssh.workbenchEnabled
    }
}

@Component({
    selector: 'ssh-workbench',
    templateUrl: './workbench.component.pug',
    styleUrls: ['./workbench.component.scss'],
})
export class WorkbenchComponent implements OnDestroy {
    view: View = 'jump'
    shortcut = ''
    onlyPending = false
    timeline = ''
    private recentHeld = false
    private releasePending = false
    private chooseNext = false
    private recentSelected = false
    queryRemote = true
    query = ''
    sources: Source[] = []
    rows: Row[] = []
    cursor = 0
    loading = false
    busy = false
    error = ''
    name = ''
    pending?: { row: Row, action: WorkAction, label: string, named: boolean }
    private stopped = false
    private renderTimer?: ReturnType<typeof setTimeout>
    projects: Project[] = []
    project?: Project
    slots: PaneSlot[] = []
    slot = 1
    private slotVersion = ''
    get favorite (): PaneSlot|undefined { return this.slots.find(x => x.n === this.slot) }
    rowKey = (_: number, row: Row): string => JSON.stringify([row.source ? this.sources.indexOf(row.source) : -1,
        row.profile, row.pane?.id, row.doc, row.memo, row.offline ? row.title : ''])
    private timer?: ReturnType<typeof setTimeout>
    private saved: Row[] = []
    private collapsed = new Map<Source, Set<string>>()

    constructor (public modal: NgbActiveModal, private app: AppService,
        private config: ConfigService, private profiles: ProfilesService, private host: ElementRef<HTMLElement>,
        private keys: HotkeysService) {}

    ngOnInit (): void {
        this.keys.disable()
        this.chooseNext = this.onlyPending = this.shortcut === 'ssh-next-task'
        this.recentHeld = this.shortcut === 'ssh-recent' && this.config.store.hotkeys?.['ssh-recent']?.includes('Ctrl-Alt-U')
        if (this.recentHeld) {
            document.addEventListener('keydown', this.cycleRecent, true)
            document.addEventListener('keyup', this.releaseRecent, true)
            window.addEventListener('blur', this.stopCycling)
        }
        const tabs = this.app.tabs.flatMap(t => t instanceof SplitTabComponent ? t.getAllTabs() : [t])
        for (const tab of tabs) {
            if (!(tab instanceof SSHTabComponent)) { continue }
            const opt = tab.profile.options
            const cached = this.queryRemote ? tab.cachedPanel : undefined
            this.sources.push({ tab, ssh: tab.sshSession, session: tab.session, socket: tab.tmuxSocketPath, exe: tab.tmuxExecutablePath,
                title: tab.profile.name + ' · ' + (tab.sshSession?.authUsername || opt.user || '?') + '@' + opt.host + ':' + (opt.port || 22),
                panes: cached?.panes ?? [], path: cached?.path ?? '', message: cached ? '正在更新' : '', cached: !!cached })
        }
        for (const p of this.config.store.profiles ?? []) {
            if (p.type === 'ssh' && p.id && !p.isTemplate && !this.sources.some(s => s.tab.profile.id === p.id)) {
                this.saved.push({ profile: p.id, title: p.name, detail: '已保存 · ' + (p.options?.host ?? '') })
            }
        }
        const cfg = this.config.store.ssh
        try {
            this.projects = checkedProjects(cfg.projects ?? [])
            this.project = this.projects.find(p => this.sources.some(s => s.tab.hasFocus && s.tab.projectName === p.name)) ?? this.projects[0]
        } catch (e) { this.error = e.message }
        try {
            this.slots = checkedSlots(cfg.paneSlots ?? [])
            this.slotVersion = JSON.stringify(cfg.paneSlots ?? [])
        } catch (e) { this.error = e.message }
        if (/^ssh-pane-slot-[1-9]$/.test(this.shortcut)) {
            this.slot = Number(this.shortcut.slice(-1))
            this.rebuild()
            void this.jumpSlot()
        } else { void this.refresh() }
    }

    private slotTarget (s: Source): string {
        const key = connectionKey(s.tab)
        return key ? JSON.stringify([key,s.socket,s.exe]) : ''
    }

    async storeSlot (row?: Row): Promise<void> {
        if (this.busy || this.loading || this.pending) { return }
        this.busy = true
        this.error = ''
        try {
            const cfg = this.config.store.ssh, old = cfg.paneSlots
            const next = this.slots.filter(x => x.n !== this.slot)
            if (row) {
                const s = row.source!, p = row.pane!
                const target = this.slotTarget(s)
                if (!this.live(s) || !s.ssh?.open || !s.session?.open || !target || s.cached || !s.panes.includes(p)) {
                    throw new Error('连接未验证或数据过期，请刷新')
                }
                next.push({ n:this.slot, target, pane:p.id, label:(s.title + ' · ' + row.title).slice(0,160) })
            }
            if (JSON.stringify(old ?? []) !== this.slotVersion) { throw new Error('收藏已变化，请重新打开工作台') }
            const value = checkedSlots(next)
            cfg.paneSlots = value
            try { await this.config.save() } catch (e) { cfg.paneSlots = old; throw e }
            this.slots = value
            this.slotVersion = JSON.stringify(value)
        } catch (e) { this.error = e.message } finally { this.busy = false }
    }

    async jumpSlot (): Promise<void> {
        if (this.busy || this.loading || this.pending) { return }
        const slot = this.favorite
        if (!slot) { this.error = '该位置尚未收藏窗格'; return }
        const targets = this.sources.filter(s => this.live(s) && s.ssh?.open && s.session?.open && this.slotTarget(s) === slot.target)
        if (!targets.length) { this.error = '请先连接收藏对应的主机与账号，确认指纹及 tmux 路径未变'; return }
        this.error = this.query = ''
        this.collapsed.clear()
        this.busy = true
        const matches: Row[] = []
        try {
            for (const s of targets) {
                if (this.stopped) { return }
                try {
                    const state = await this.request(s,'list')
                    if (!this.live(s) || this.slotTarget(s) !== slot.target) { continue }
                    s.panes = state.panes
                    s.cached = false
                    s.path = state.path
                    const p = s.panes.find(x => x.id === slot.pane)
                    if (p) { matches.push({source:s,pane:p,title:p.session + ':' + p.index + ' · ' + p.window,detail:p.path}) }
                } catch { s.panes = []; s.message = '未能读取窗格' }
            }
        } finally { this.busy = false }
        if (this.stopped) { return }
        this.rebuild(true)
        if (!matches.length) { this.error = '未找到原窗格，可能已关闭、重启或无法读取'; return }
        if (matches.length > 1) {
            this.rows = matches.map(r => ({...r,title:'标签 ' + (this.sources.indexOf(r.source!)+1) + ' · ' + r.title}))
            this.error = '多个标签匹配，请选择目标'
            return
        }
        await this.choose(matches[0])
    }

    private member (s: Source, e: ProjectEntry): boolean {
        return !!s.ssh?.open && !!s.session?.open && !!e.user && !!e.fingerprint &&
            e.profile === s.tab.profile.id && e.endpoint === endpoint(s.tab.profile.options) &&
            e.user === s.ssh.authUsername && e.fingerprint === s.ssh.serverFingerprint
    }

    private stopCycling = () => {
        this.recentHeld = this.releasePending = false
        document.removeEventListener('keydown', this.cycleRecent, true)
        document.removeEventListener('keyup', this.releaseRecent, true)
        window.removeEventListener('blur', this.stopCycling)
    }
    private cycleRecent = (e: KeyboardEvent) => {
        if (!this.recentHeld || e.isComposing || e.keyCode === 229) { return }
        if (e.code !== 'KeyU' || !e.altKey || !e.ctrlKey) { this.stopCycling(); return }
        e.preventDefault()
        e.stopImmediatePropagation()
        if (!e.repeat && this.rows.length) {
            this.cursor = (this.cursor + 1) % this.rows.length
            this.recentSelected = true
            this.scrollToCursor()
        }
    }
    private releaseRecent = (e: KeyboardEvent) => {
        if (this.recentHeld && ['Control','Alt'].includes(e.key)) {
            this.stopCycling()
            this.recentSelected = !!this.rows[this.cursor]
            this.releasePending = true
            this.advance()
        }
    }
    private scrollToCursor (): void {
        requestAnimationFrame(() => this.host.nativeElement.querySelector('.selected')?.scrollIntoView({ block: 'nearest' }))
    }
    private advance (): void {
        if (this.stopped || this.pending || this.busy || this.loading) { return }
        if (this.chooseNext) {
            this.chooseNext = false
            if (!this.rows.length) { this.error = '没有待处理的关注项'; return }
            void this.choose(this.rows[0])
        } else if (this.releasePending && this.view === 'recent') {
            this.releasePending = false
            if (this.rows[this.cursor]) { void this.choose(this.rows[this.cursor]) }
        }
    }

    ngOnDestroy (): void {
        this.stopCycling()
        this.stopped = true
        clearTimeout(this.renderTimer)
        clearTimeout(this.timer)
        this.keys.enable()
    }

    private live (s: Source): boolean {
        const t = s.tab
        return !this.stopped && this.app.tabs.includes(t.parent ?? t) && (!t.parent || !(t.parent instanceof SplitTabComponent) || t.parent.getAllTabs().includes(t)) &&
            t.session === s.session && t.sshSession === s.ssh && t.tmuxSocketPath === s.socket && t.tmuxExecutablePath === s.exe
    }

    private async request (s: Source, action: WorkAction, id = '', name = '') {
        if (!this.live(s) || !s.session?.open || !s.ssh?.open || !s.session.shell) { throw new Error('连接已变化或断开，请重新打开工作台') }
        if (action !== 'list' && s.tab.readOnly) { throw new Error('只读观察模式下不能改变 tmux') }
        if (action === 'list') { return s.ssh.panelSnapshot(s.session.shell, s.socket, s.exe, 'list') }
        return s.ssh.workbench(s.session.shell, s.socket, s.exe, action, id, name)
    }

    async refresh (): Promise<void> {
        if (this.loading || this.stopped || this.pending || this.busy) { return }
        clearTimeout(this.timer)
        // An explicit next-task request may refresh already watched connections only.
        const watchedOnly = this.chooseNext
        if (!this.queryRemote && !watchedOnly) { this.rebuild(); this.advance(); return }
        this.loading = true
        this.rebuild()
        const queue = watchedOnly ? this.sources.filter(s => s.tab.watching) :
            this.view === 'project' ? this.sources.filter(s => this.project?.entries.some(e => this.member(s,e))) : [...this.sources]
        const worker = async () => {
            while (queue.length && !this.stopped) {
                const s = queue.shift()!
                try {
                    const snapshot = await this.request(s, 'list')
                    if (!this.live(s)) { throw new Error('连接已变化') }
                    s.cached = false
                    s.tab.rememberPanel(snapshot)
                    s.panes = snapshot.panes
                    s.path = snapshot.path
                    s.message = s.panes.length ? '' : '普通 SSH'
                } catch (e) {
                    s.panes = []
                    s.message = String(e.message).slice(0, 160)
                }
                if (!this.stopped && !this.renderTimer) {
                    this.renderTimer = setTimeout(() => {
                        this.renderTimer = undefined
                        if (!this.stopped) { this.rebuild() }
                    }, 70)
                }
            }
        }
        await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker))
        clearTimeout(this.renderTimer)
        this.renderTimer = undefined
        if (this.stopped) { return }
        this.loading = false
        this.rebuild()
        this.schedule()
        this.advance()
    }

    private schedule (): void {
        clearTimeout(this.timer)
        if (!this.stopped && this.queryRemote && this.view === 'tasks' && !this.pending) {
            this.timer = setTimeout(() => { void this.refresh() }, 10000)
        }
    }

    selectProject (p: Project): void {
        this.project = p
        this.rebuild(true)
        void this.refresh()
    }

    mode (view: View): void {
        this.stopCycling()
        this.onlyPending = this.chooseNext = false
        this.view = view
        this.query = ''
        this.cancel()
        this.rebuild(true)
    }

    toggle (s: Source, key: string): void {
        const closed = this.collapsed.get(s) ?? new Set<string>()
        if (closed.has(key)) { closed.delete(key) } else { closed.add(key) }
        this.collapsed.set(s, closed)
        this.rebuild()
    }

    rebuild (reset = false): void {
        const old = reset ? null : this.rows[this.cursor]
        const rows: Row[] = []
        const project = this.view === 'project' ? this.project : undefined
        const offline = new Set<string>()
        for (const e of project?.entries ?? []) {
            if (this.sources.some(s => this.member(s,e)) || offline.has(e.profile)) { continue }
            offline.add(e.profile)
            const title = this.config.store.profiles.find(p => p.id === e.profile)?.name || e.title || e.profile
            if (workMatches(this.query,title,e.folder)) {
                rows.push({ title, profile:e.profile, offline:true, detail:'离线或身份不匹配 · 从项目分组恢复连接' })
            }
        }
        for (const s of this.sources) {
            if (this.view === 'project') {
                const entries = project?.entries.filter(e => this.member(s,e))
                if (!entries?.length || !project) { continue }
                const docs = new Set(entries.flatMap(e => e.docs.map(d => d.path)))
                for (const d of s.tab.filePanel?.documents ?? []) { if (d.file) { docs.add(d.file.fullPath) } }
                for (const doc of docs) {
                    if (workMatches(this.query,s.title,doc)) { rows.push({ source:s,doc,title:'文档 · ' + doc,detail:s.title }) }
                }
                for (const memo of new Set(project.memos.filter(Boolean))) {
                    if (!s.tab.readOnly && workMatches(this.query,s.title,memo)) {
                        rows.push({source:s,memo,title:'备忘录 · ' + memo,detail:'追加到草稿，不执行 · ' + s.title})
                    }
                }
            }
            const show = workMatches(this.query, s.title, s.path, s.tab.title || '')
            if (this.view !== 'tasks' && (this.view === 'jump' || this.view === 'project' || !s.panes.length) && show) {
                rows.push({ source: s, title: s.title, detail: [s.message || 'SSH 标签', s.path].join(' · ') })
            }
            let group = '', win = ''
            for (const p of s.panes) {
                const watch = s.tab.watches.get(p.id)
                if (this.view === 'tasks' && this.onlyPending && !watch?.inbox.pending()) { continue }
                if (this.view === 'tasks' && !watch && !/codex|claude|mgraftcp|\bmg:cc\b/i.test(p.command + ' ' + p.window)) { continue }
                const title = p.session + ':' + p.index + '  ' + p.window + ' · ' + p.command
                if (!workMatches(this.query, s.title, title, p.path, p.title, p.id, watch?.remark || '')) { continue }
                const [, session, windowID] = p.id.split(':')
                const windowKey = session + ':' + windowID
                const sessionHeader = session !== group
                const windowHeader = windowKey !== win
                if (this.view === 'tree' && !this.query && ((!sessionHeader && this.collapsed.get(s)?.has(session)) ||
                    (!windowHeader && this.collapsed.get(s)?.has(windowKey)))) { continue }
                rows.push({ source: s, pane: p, title, detail: p.path, sessionHeader, windowHeader })
                group = session
                win = windowKey
            }
        }
        if (this.view === 'jump') { rows.push(...this.saved.filter(s => workMatches(this.query, s.title, s.detail))) }
        if (this.view === 'recent') {
            const age = (r: Row) => r.source?.tab.paneVisits.get(r.pane?.id ?? '') || 0
            rows.sort((a,b) => age(b) - age(a))
        }
        if (this.view === 'tasks') {
            const rank = (r: Row) => {
                const w = r.source?.tab.watches.get(r.pane!.id)
                return Number(!!w?.inbox.pending()) * 4 + Number(!!w?.pinned) * 2 + Number(!!w?.waiting)
            }
            rows.sort((a, b) => rank(b) - rank(a))
        }
        this.rows = rows
        const previousIndex = old ? rows.findIndex(r => this.rowKey(0,r) === this.rowKey(0,old)) : -1
        if (this.view === 'recent' && !this.query && !this.recentSelected) {
            this.cursor = Math.max(0, rows.findIndex(r => !r.source?.tab.hasFocus || r.pane && !r.pane.active))
        } else {
            this.cursor = Math.max(0, previousIndex)
            if (this.recentSelected && old && previousIndex < 0) { this.stopCycling(); this.error = '目标已变化，请重新选择' }
        }
    }

    hidden (s: Source, p: WorkPane, session: boolean): boolean {
        return this.view === 'tree' && !this.query && !!this.collapsed.get(s)?.has(this.key(p, session))
    }
    key (p: WorkPane, session: boolean): string { return p.id.split(':').slice(1, session ? 2 : 3).join(':') }
    status (p: WorkPane): string { return taskLabel(p, Date.now() / 1000) }
    elapsed (start: number): string {
        const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000))
        return seconds < 60 ? '< 1 分钟' : Math.floor(seconds / 60) + ' 分钟'
    }

    navigate (event: KeyboardEvent): void {
        if (event.isComposing || event.keyCode === 229 || !this.rows.length || this.pending || this.busy) { return }
        this.chooseNext = false
        this.recentSelected = true
        if (event.key === 'Enter') {
            event.preventDefault()
            if (!event.repeat) { void this.choose(this.rows[this.cursor]) }
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            this.cursor = (this.cursor + (event.key === 'ArrowDown' ? 1 : -1) + this.rows.length) % this.rows.length
            requestAnimationFrame(() => this.host.nativeElement.querySelector('.selected')?.scrollIntoView({ block: 'nearest' }))
        }
    }

    async choose (row: Row): Promise<void> {
        if (this.busy || this.pending) { return }
        this.stopCycling()
        this.chooseNext = false
        const s = row.source
        if (row.offline) { this.modal.close('ssh-projects'); return }
        if (this.view === 'project' && (!s || !this.live(s) || !this.project?.entries.some(e => this.member(s,e)))) {
            this.error = '项目连接已变化，请重新打开工作台'
            return
        }
        if (s && (row.doc || row.memo)) {
            this.modal.close({projectTab:s.tab, session:s.session, ssh:s.ssh, doc:row.doc, memo:row.memo})
            return
        }
        if (row.pane && s && (this.hidden(s, row.pane, true) || this.hidden(s, row.pane, false))) { return }
        if (!s || row.pane && (!row.pane.active || s.cached)) {
            this.ask(row, 'jump', s ? '定位窗格（共享客户端也可能切换）' : '打开已保存的 SSH 连接')
            return
        }
        this.focus(row)
    }

    private focus (row: Row): void {
        const s = row.source!
        if (!this.live(s)) { this.error = '标签或连接已变化，请重新打开工作台'; return }
        if (row.pane) {
            s.tab.recordVisit(row.pane)
            s.tab.watches.get(row.pane.id)?.inbox.mark(false)
        }
        this.modal.close()
        this.app.selectTab(s.tab.parent ?? s.tab)
        s.tab.revealTerminal()
    }

    ask (row: Row, action: WorkAction, label: string): void {
        if (this.busy || this.pending) { return }
        clearTimeout(this.timer)
        this.error = this.name = ''
        this.pending = { row, action, label, named: action.startsWith('rename-') || action === 'new-session' }
    }

    cancel (): void {
        this.pending = undefined
        this.error = ''
        this.schedule()
    }

    async confirm (): Promise<void> {
        if (!this.pending || this.busy) { return }
        const { row, action, named } = this.pending
        if (named && !this.name.trim()) { this.error = '请输入名称'; return }
        this.busy = true
        this.error = ''
        try {
            if (!row.source) {
                const profile = this.config.store.profiles.find(p => p.type === 'ssh' && !p.isTemplate && p.id === row.profile)
                if (!profile) { throw new Error('连接配置不存在') }
                this.modal.close()
                await this.profiles.openNewTabForProfile(profile)
                return
            }
            await this.request(row.source, action, row.pane!.id, this.name.trim())
            if (this.stopped) { return }
            if (action === 'jump') { this.focus(row); return }
            this.pending = undefined
        } catch (e) {
            this.error = e.message
        } finally { this.busy = false }
        if (!this.pending) { await this.refresh() }
    }

    async follow (s: Source, p: WorkPane): Promise<void> {
        if (!this.live(s)) { this.error = '连接已变化'; return }
        if (s.tab.watches.has(p.id)) { s.tab.stopWatching(p.id) } else { await s.tab.watchCurrentPane(p.id) }
        this.rebuild()
    }
}
