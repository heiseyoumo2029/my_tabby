import { Component, OnDestroy } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { AppService, NewTabParameters, BaseTabComponent, SplitContainer, SplitTabComponent, TabsService, ConfigService, HotkeysService, PlatformService, ProfilesService } from 'tabby-core'
import { checkedProjects, Geometry, endpoint, Project, ProjectEntry, projectEntry } from '../session/projects'
import { sshTabs } from './dualFiles.component'
import { SSHTabComponent } from './sshTab.component'
import type { SSHProfile } from '../api'
import { tmuxThemes, tmuxTerminalScheme } from 'tabby-terminal'

@Component({
    selector: 'ssh-projects',
    templateUrl: './projects.component.pug',
    styles: [`
        .modal-body { max-height:72vh; overflow:auto; }
        .group { border-left:4px solid; padding-left:.5rem; margin:.75rem 0; }
        .line { display:flex; flex-wrap:wrap; align-items:center; gap:.4rem; padding:.25rem; }
        .member { border-bottom:1px solid #8883; cursor:grab; }
        .member button { text-align:left; overflow-wrap:anywhere; }
        .tabs { max-height:20vh; overflow:auto; }
    `],
})
export class ProjectsComponent implements OnDestroy {
    projects: Project[] = []
    tabs: { tab: SSHTabComponent, selected: boolean, available: boolean }[] = []
    name = ''
    color = '#4f9bf7'
    theme = ''
    themes = tmuxThemes
    memos = ['', '', '']
    memoTitles: string[] = []
    capturePane = false
    restorePane = false
    busy = false
    error = ''
    message = ''
    invalid = false
    editing?: Project
    replaceMembers = false
    undoList?: Project[]

    async undo (): Promise<void> {
        if (!this.undoList || this.busy || this.editing) { return }
        this.busy = true
        try {
            await this.commit(this.undoList)
            this.undoList = undefined
            this.message = '已撤销上一次项目修改'
            this.error = ''
        } catch (e) { this.error = e.message }
        finally { this.busy = false }
    }
    private dragged?: { project: Project, index: number }
    private closed = false
    private saved: unknown

    constructor (public modal: NgbActiveModal, private app: AppService, private config: ConfigService, private keys: HotkeysService,
        private profiles: ProfilesService, private platform: PlatformService, private creator: TabsService) {}

    ngOnInit (): void {
        this.keys.disable()
        this.saved = this.config.store.ssh.projects
        const memos = this.config.store.terminal.commandMemo
        if (Array.isArray(memos)) {
            const labels: string[] = memos.filter(m => m?.kind === 'command' && typeof m.title === 'string').map(m => m.title)
            this.memoTitles = labels.filter((title, i) => labels.indexOf(title) === i && labels.lastIndexOf(title) === i)
        }
        try { this.projects = checkedProjects(this.saved) }
        catch (e) { this.error = e.message; this.invalid = true }
        this.refresh()
    }

    ngOnDestroy (): void { this.closed = true; this.keys.enable() }

    private profile (id: string) {
        return this.config.store.profiles.find(p => p.id === id && p.type === 'ssh' && !p.isTemplate)
    }

    refresh (): void {
        this.tabs = sshTabs(this.app).map(tab => {
            const available = !!tab.profile.id && !!this.profile(tab.profile.id)
            return { tab, available, selected: available }
        })
    }

    private async snapshot (t: SSHTabComponent): Promise<ProjectEntry> {
        const top = t.parent ?? t, ssh = t.sshSession, shell = t.session
        const panel = t.filePanel
        const entry = projectEntry({
            profile: t.profile.id, endpoint: endpoint(t.profile.options), title: top.customTitle || '',
            highlight: top.tabHighlight, layout: t.layout, stacked: t.lastSplit === 'stacked', share: t.terminalShares[t.lastSplit],
            folder: t.sftpPath, active: panel?.preview?.fullPath || '',
            docs: (panel?.documents ?? []).map(d => ({ path: d.file!.fullPath, pinned: !!d.pinned, scroll:d.file?.readerOffset })),
            pane: '', fingerprint: ssh?.serverFingerprint || '', user: ssh?.authUsername || '',
        })
        if (this.capturePane && ssh?.open && shell?.shell && entry.fingerprint) {
            const state = await ssh.workbench(shell.shell, t.tmuxSocketPath, t.tmuxExecutablePath, 'list')
            entry.pane = state.panes.find(p => p.active)?.id ?? ''
            entry.watches = [...t.watches].filter(([id]) => state.panes.some(p => p.id === id))
                .map(([id,w]) => ({id,remark:w.remark,pinned:w.pinned,muted:w.muted}))
        }
        if (t.session !== shell || t.sshSession !== ssh || !sshTabs(this.app).includes(t)) { throw new Error('连接已变化，请刷新后重试') }
        return entry
    }

    private async commit (next: Project[]): Promise<void> {
        const ssh = this.config.store.ssh
        if (this.closed || this.invalid || JSON.stringify(ssh.projects) !== JSON.stringify(this.saved)) {
            throw new Error('配置已变化，请重新打开项目面板')
        }
        const value = checkedProjects(next).sort((a, b) => Number(b.pinned) - Number(a.pinned))
        ssh.projects = value
        try { await this.config.save() }
        catch (e) {
            if (ssh.projects === value) { ssh.projects = this.saved }
            throw e
        }
        this.undoList = this.projects
        this.saved = value
        this.projects = checkedProjects(value)
    }

    private geometry (tabs: SSHTabComponent[]): Geometry[] {
        const visit = (node: BaseTabComponent|SplitContainer): Geometry|null => {
            if (node instanceof SplitTabComponent) { return visit(node.root) }
            if (!(node instanceof SplitContainer)) {
                const index = tabs.indexOf(node as SSHTabComponent)
                return index < 0 ? null : index
            }
            const children: Geometry[] = [], ratios: number[] = []
            node.children.forEach((child,i) => {
                const saved = visit(child)
                if (saved !== null) { children.push(saved); ratios.push(node.ratios[i]) }
            })
            if (children.length < 2) { return children[0] ?? null }
            const total = ratios.reduce((a,b) => a+b,0)
            return { orientation:node.orientation, ratios:ratios.map(n => n/total), children }
        }
        return this.app.tabs.map(visit).filter((x): x is Geometry => x !== null)
    }

    async save (): Promise<void> {
        if (this.busy || this.invalid) { return }
        this.error = this.message = ''
        this.busy = true
        try {
            const name = this.name.trim()
            if (!name || this.projects.some(p => p !== this.editing && p.name === name)) { throw new Error('请输入不重复的项目名') }
            const selected = this.tabs.filter(row => row.selected && row.available)
            const prior = this.editing
            const capture = !prior || this.replaceMembers
            if (capture && (!selected.length || selected.length > 32)) { throw new Error('请选择 1–32 个已保存配置的 SSH 标签') }
            const entries: ProjectEntry[] = capture ? [] : [...prior!.entries]
            for (const { tab } of capture ? selected : []) {
                if (this.closed) { return }
                entries.push(await this.snapshot(tab))
            }
            if (prior && capture) {
                const list = (items: ProjectEntry[]) => items.map(e => this.label(e)).join('\n')
                const result = await this.platform.showMessageBox({ type: 'warning', message: '用当前快照替换原项目成员和布局？',
                    detail: '原有 ' + prior.entries.length + ' 项：\n' + list(prior.entries) + '\n\n替换为 ' + entries.length + ' 项：\n' + list(entries),
                    buttons: ['取消', '替换'], defaultId: 0, cancelId: 0 })
                if (this.closed || result.response !== 1) { return }
            }
            const geometry = capture ? this.geometry(selected.map(row => row.tab)) : prior?.geometry
            const focused = capture ? Math.max(0,selected.findIndex(row => row.tab.hasFocus)) : prior?.focused
            const group = { name, geometry, focused, color: this.color, theme: this.theme, memos: this.memos, entries, pinned: prior?.pinned ?? false, collapsed: prior?.collapsed ?? false }
            await this.commit(this.editing ? this.projects.map(p => p === this.editing ? group : p) : [...this.projects, group])
            this.edit()
            this.message = '已保存 ' + name
        } catch (e) { this.error = e.message }
        finally { this.busy = false }
    }

    edit (p?: Project): void {
        this.editing = p
        this.replaceMembers = false
        this.name = p?.name ?? ''
        this.color = p?.color ?? '#4f9bf7'
        this.theme = p?.theme ?? ''
        this.memos = p ? [...p.memos] : ['', '', '']
        this.refresh()
        if (p) {
            const matches = this.matches(p)
            this.tabs.forEach(row => { row.selected = matches.includes(row.tab) })
        }
    }

    async update (p: Project, change: Partial<Project>|null): Promise<void> {
        if (this.busy || this.editing) { return }
        this.busy = true
        this.error = this.message = ''
        try {
            if (!change && (await this.platform.showMessageBox({ type: 'warning', message: '删除项目「' + p.name + '」？不会关闭标签或删除连接。',
                buttons: ['取消', '删除'], defaultId: 0, cancelId: 0 })).response !== 1) { return }
            await this.commit(change ? this.projects.map(g => g === p ? { ...g, ...change } : g) : this.projects.filter(g => g !== p))
        } catch (e) { this.error = e.message }
        finally { this.busy = false }
    }

    drag (p: Project, index: number): void { this.dragged = { project: p, index } }
    drop (p: Project, to: number): void {
        if (this.dragged?.project !== p) { return }
        this.move(p, this.dragged.index, to)
        this.dragged = undefined
    }
    move (p: Project, from: number, to: number): void {
        if (to < 0 || to >= p.entries.length || from === to) { return }
        const entries = [...p.entries]
        entries.splice(to, 0, entries.splice(from, 1)[0])
        const index = (n: number) => entries.indexOf(p.entries[n])
        const remap = (node: Geometry): Geometry => typeof node === 'number' ? index(node) :
            { ...node, children:node.children.map(remap) }
        const geometry = p.geometry?.map(remap)
        const first = (node: Geometry): number => typeof node === 'number' ? node : Math.min(...node.children.map(first))
        geometry?.sort((a,b) => first(a)-first(b))
        void this.update(p, { entries, geometry, focused:index(p.focused ?? 0) })
    }

    private matches (p: Project) {
        // Matching consumes each candidate once. Never splice a caller-owned
        // list while the user is only previewing a restore or cancelling it.
        const tabs = [...sshTabs(this.app)]
        return p.entries.map(e => {
            const match = (t: SSHTabComponent) => t.profile.id === e.profile && endpoint(t.profile.options) === e.endpoint
            let i = tabs.findIndex(t => match(t) && ((t.parent ?? t).customTitle || '') === e.title)
            if (i < 0) { i = tabs.findIndex(match) }
            return i < 0 ? undefined : tabs.splice(i, 1)[0]
        })
    }

    locate (p: Project, index: number): void {
        const t = this.matches(p)[index]
        if (!t) { this.error = '该标签未打开，请恢复项目'; return }
        this.modal.close()
        this.app.selectTab(t.parent ?? t)
        t.focusPathTerminal()
    }

    label (e: ProjectEntry): string {
        return (e.title || this.profile(e.profile)?.name || '配置已移除') + ' · ' + e.folder + (e.pane ? ' · ' + e.pane.split(':')[3] : '')
    }

    async openSnapshot (p: Project): Promise<void> {
        if (this.busy || !p.geometry) { return }
        this.busy = true
        this.error = this.message = ''
        const jump = this.restorePane
        try {
            const targets = p.entries.map(entry => {
                const profile = this.profile(entry.profile)
                if (!profile || endpoint(this.profiles.getConfigProxyForProfile<SSHProfile>(profile).options) !== entry.endpoint) {
                    throw new Error('配置已移除或主机已变更：' + this.label(entry))
                }
                return {entry,profile}
            })
            const answer = await this.platform.showMessageBox({type:'warning',message:'按快照新开 ' + p.geometry.length + ' 个标签、' + targets.length + ' 个 SSH 终端？',
                detail:targets.map(({entry}) => entry.endpoint + ' · ' + entry.folder).join('\n') +
                    '\n不拆分已有标签。按已保存配置登录（包括登录脚本）。' + (jump ? '将尝试切换共享 tmux 并恢复关注，不恢复提示识别。' : ''),
                buttons:['取消','新开快照'], defaultId:0,cancelId:0})
            if (this.closed || answer.response !== 1) { return }
            const theme = tmuxThemes.find(t => t.id === p.theme)
            const params: NewTabParameters<BaseTabComponent>[] = []
            for (const {entry,profile} of targets) {
                const item = await this.profiles.newTabParametersForProfile(profile)
                if (!item || item.type !== SSHTabComponent || this.closed || this.profile(entry.profile) !== profile ||
                    endpoint(this.profiles.getConfigProxyForProfile<SSHProfile>(profile).options) !== entry.endpoint) {
                    throw new Error('SSH 配置或标签已变化')
                }
                item.inputs = { ...item.inputs, projectName:p.name, projectMemos:[...p.memos],
                    terminalSchemeOverride:theme ? tmuxTerminalScheme(theme) : null,
                    pendingProject:{ ...entry, pane:jump ? entry.pane : '' } }
                params.push(item)
            }
            const verifyTarget = (index: number) => {
                const {profile,entry} = targets[index]
                if (this.profile(entry.profile) !== profile ||
                    endpoint(this.profiles.getConfigProxyForProfile<SSHProfile>(profile).options) !== entry.endpoint) {
                    throw new Error('SSH 目标已变更，未继续创建分屏')
                }
            }
            const leaves: SSHTabComponent[] = []
            const make = (node: Geometry): SplitContainer|SSHTabComponent => {
                if (typeof node === 'number') {
                    const tab = this.creator.create(params[node]) as SSHTabComponent
                    leaves[node] = tab
                    return tab
                }
                const branch = new SplitContainer()
                branch.orientation = node.orientation
                branch.ratios = [...node.ratios]
                branch.children = node.children.map(make)
                return branch
            }
            for (const tree of p.geometry) {
                if (this.closed) { break }
                // Building the preceding group may have waited for Angular initialization.
                // Recheck the whole next group before creating any of its component views.
                const verify = (node: Geometry): void => {
                    if (typeof node === 'number') { verifyTarget(node) } else { node.children.forEach(verify) }
                }
                verify(tree)
                const root = make(tree)
                const owner = this.creator.create({ type:SplitTabComponent })
                const attaching = owner.add(root,null,'r')
                this.app.addTabRaw(owner)
                await attaching
                owner.layout()
                const index = leaves.indexOf(owner.getAllTabs()[0] as SSHTabComponent)
                if (index >= 0) {
                    owner.customTitle = targets[index].entry.title
                    this.app.setTabHighlight(owner,targets[index].entry.highlight || p.color)
                }
            }
            const active = leaves[p.focused ?? 0]
            if (!this.closed && active?.parent instanceof SplitTabComponent) {
                this.app.selectTab(active.parent)
                active.parent.focus(active)
            }
            this.message = '已按快照创建分屏，SSH 正在登录'
        } catch (e) { this.error = e.message } finally { this.busy = false; this.refresh() }
    }

    async restore (p: Project, reconnect = false): Promise<void> {
        if (this.busy) { return }
        this.busy = true
        this.error = this.message = ''
        const jump = this.restorePane && !reconnect
        try {
            const current = this.matches(p)
            const plan = p.entries.map((entry, i) => {
                const profile = this.profile(entry.profile)
                const resolved = profile && this.profiles.getConfigProxyForProfile<SSHProfile>(profile)
                if (!resolved || endpoint(resolved.options) !== entry.endpoint) { throw new Error('配置已移除或目标变化：' + this.label(entry)) }
                return { entry, profile, tab: current[i], label: resolved.options.user + '@' + resolved.options.host + ':' + (resolved.options.port || 22) }
            }).filter(r => !reconnect || r.tab && !r.tab.session?.open)
            if (!plan.length) { this.message = '没有已断开的项目标签'; return }
            const result = await this.platform.showMessageBox({ type: 'warning', message: (reconnect ? '仅重连已断开的标签' : '恢复项目') + '：' + p.name,
                detail: plan.map(r => r.label + ' · ' + (r.tab ? r.tab.session?.open ? '复用' : '重连' : '新建') +
                    (reconnect ? '' : ' · ' + r.entry.folder + ' · ' + r.entry.docs.length + ' 份文档')).join('\n') +
                    '\n新建和重连沿用已保存的登录设置（含登录脚本），不回放历史输入。' +
                    (reconnect ? '' : '复用会替换文件面板并排列标签。') + (jump ? '切换 tmux 可能影响共享客户端。' : ''),
                buttons: ['取消', '确认'], defaultId: 0, cancelId: 0 })
            if (this.closed || result.response !== 1) { return }
            let count = 0
            const failures: string[] = []
            const theme = tmuxThemes.find(t => t.id === p.theme)
            const ordered = new Set<SSHTabComponent['parent']|SSHTabComponent>()
            for (const row of plan) {
                if (this.closed) { break }
                try {
                    const view = { ...row.entry, pane: jump ? row.entry.pane : '' }
                    if (this.profile(view.profile) !== row.profile || endpoint(this.profiles.getConfigProxyForProfile<SSHProfile>(row.profile).options) !== view.endpoint) {
                        throw new Error('配置已变化')
                    }
                    let t = row.tab
                    if (!t) {
                        const params = await this.profiles.newTabParametersForProfile(row.profile)
                        if (this.closed) { break }
                        if (!params || params.type !== SSHTabComponent) { throw new Error('无法创建 SSH 标签') }
                        params.inputs = { ...params.inputs, pendingProject: view, projectName: p.name, projectMemos: [...p.memos],
                            terminalSchemeOverride: theme ? tmuxTerminalScheme(theme) : null }
                        t = this.app.openNewTab(params) as SSHTabComponent
                    } else {
                        if (!sshTabs(this.app).includes(t)) { throw new Error('标签已关闭') }
                        if (!t.session?.open) { await t.reconnect() }
                        if (this.closed || !sshTabs(this.app).includes(t)) { break }
                        if (!t.session?.open) { throw new Error('重连未完成') }
                        if (!reconnect) { await t.restoreProject(view) }
                    }
                    if (!reconnect) {
                        if (this.closed || !sshTabs(this.app).includes(t)) { break }
                        if (row.tab) {
                            t.projectName = p.name
                            t.projectMemos = [...p.memos]
                            t.terminalSchemeOverride = theme ? tmuxTerminalScheme(theme) : null
                            t.configure()
                        }
                        const top = t.parent ?? t
                        top.customTitle = view.title
                        this.app.setTabHighlight(top, view.highlight || p.color)
                        if (!ordered.has(top)) {
                            this.app.moveTabToIndex(top, this.app.tabs.length - 1)
                            ordered.add(top)
                        }
                    }
                    count++
                } catch (e) { failures.push(row.label + '：' + e.message) }
            }
            this.message = '已处理 ' + count + ' 个标签；新连接可能仍在登录。'
            this.error = failures.join('；')
            this.refresh()
        } catch (e) { this.error = e.message }
        finally { this.busy = false }
    }
}
