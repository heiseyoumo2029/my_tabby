import { Component, HostBinding, OnDestroy } from '@angular/core'
import { commandSlots } from '../session/shellCommands'
import { X11Socket } from '../session/x11'
import { AppService, ConfigService, FileTransfer, HostAppService, Platform, PlatformService, SplitTabComponent, TerminalColorScheme } from 'tabby-core'
import { tmuxTerminalScheme, tmuxThemes, TmuxTheme } from 'tabby-terminal'
import { SSHTabComponent } from './sshTab.component'
import { SSHSession } from '../session/ssh'
import { previewTmuxPreset, deployTmuxPreset, TmuxPresetOptions } from '../session/tmuxPresets'
import { tmuxAppearance } from '../session/tmuxAppearance'

type SchemeSlot = 'colorScheme'|'lightColorScheme'

interface PresetTarget {
    tab: SSHTabComponent
    session: SSHSession
    label: string
    socket: string
    selected: boolean
    result: string
}

/** @hidden */
@Component({
    templateUrl: './sshSettingsTab.component.pug',
    styleUrls: ['./sshSettingsTab.component.scss'],
})
export class SSHSettingsTabComponent implements OnDestroy {
    commandSlots = commandSlots
    toolbarItems = [
        { id: 'files', label: 'SFTP' }, { id: 'draft', label: '草稿' },
        { id: 'address', label: '连接信息' }, { id: 'copy', label: '复制按钮' },
        { id: 'directory', label: '目录模式' }, { id: 'tip', label: '目录提示' },
        { id: 'reconnect', label: '重连' }, { id: 'all', label: '批量重连' }, { id: 'ports', label: '端口' },
    ]
    toolbarHidden = new Set<string>()
    private initialToolbar = [...this.toolbarItems]

    moveTool (from: number, offset: number): void {
        const index = from + offset
        if (index < 0 || index >= this.toolbarItems.length) { return }
        this.toolbarItems.splice(index, 0, this.toolbarItems.splice(from, 1)[0])
        this.saveTools()
    }
    toggleTool (id: string): void {
        if (this.toolbarHidden.has(id)) { this.toolbarHidden.delete(id) } else { this.toolbarHidden.add(id) }
        this.saveTools()
    }
    resetTools (): void {
        this.toolbarItems = [...this.initialToolbar]
        this.toolbarHidden.clear()
        this.config.store.ssh.toolbarMode = 'auto'
        this.saveTools()
    }
    private saveTools (): void {
        this.config.store.ssh.toolbarOrder = this.toolbarItems.map(item => item.id)
        this.config.store.ssh.toolbarHidden = [...this.toolbarHidden]
        void this.config.save()
    }
    Platform = Platform
    defaultX11Display: string
    themes: TmuxTheme[] = tmuxThemes
    preset: TmuxPresetOptions = { theme: 'classic', labels: 'process', position: 'top', processColors: true, reload: false, base: false }
    private beforeOriginal?: TmuxPresetOptions
    appearanceStatus = ''
    private previousScheme?: { slot: SchemeSlot, scheme: TerminalColorScheme, applied: TerminalColorScheme }

    get previewTheme (): TmuxTheme { return this.themes.find(t => t.id === this.preset.theme) ?? this.themes[0] }
    get showProcessColors (): boolean { return this.preset.labels !== 'name' && this.preset.processColors }
    get activeSlot (): SchemeSlot {
        const mode = this.config.store.appearance.colorSchemeMode
        return (mode === 'auto' ? this.platform.getTheme() : mode) === 'light' ? 'lightColorScheme' : 'colorScheme'
    }

    get canUndoScheme (): boolean {
        const prev = this.previousScheme
        return !!prev && this.config.store.terminal[prev.slot] === prev.applied
    }

    async saveAppearance (local: boolean): Promise<void> {
        const appearance = tmuxAppearance(this.preset)
        if (!appearance || this.busy) { return }
        const { terminal, ssh } = this.config.store
        const previous = ssh.tmuxAppearance
        const slot = this.activeSlot
        const scheme = terminal[slot]
        const applied = tmuxTerminalScheme(this.previewTheme)
        this.busy = true
        ssh.tmuxAppearance = appearance
        if (local) { terminal[slot] = applied }
        try {
            await this.config.save()
            if (local) { this.previousScheme = { slot, scheme, applied } }
            const mode = slot === 'lightColorScheme' ? '浅色' : '深色'
            this.appearanceStatus = this.previewTheme.name + (local ? ' 已保存并应用到本机' + mode + '模式。' : ' 外观已保存。') + '未更改远端。'
        } catch {
            if (ssh.tmuxAppearance === appearance) { ssh.tmuxAppearance = previous }
            if (local && terminal[slot] === applied) { terminal[slot] = scheme }
            this.appearanceStatus = '保存失败，请检查本机配置是否可写。'
        } finally { this.busy = false }
    }

    async undoScheme (): Promise<void> {
        const prev = this.previousScheme
        if (!prev || !this.canUndoScheme || this.busy) { return }
        const terminal = this.config.store.terminal
        this.busy = true
        terminal[prev.slot] = prev.scheme
        try {
            await this.config.save()
            this.previousScheme = undefined
            this.appearanceStatus = '已恢复本机终端配色，保留保存的 tmux 外观。'
        } catch {
            if (terminal[prev.slot] === prev.scheme) { terminal[prev.slot] = prev.applied }
            this.appearanceStatus = '恢复失败，请检查本机配置是否可写。'
        } finally { this.busy = false }
    }

    selectTheme (theme: string): void {
        if (theme === this.preset.theme) { return }
        this.appearanceStatus = ''
        if (theme === 'original') {
            this.beforeOriginal = this.preset
            this.preset = { ...this.preset, theme, labels: 'directory', processColors: true, position: 'top', base: false }
        } else {
            // Never carry Original's opt-in key bindings back to another theme.
            this.preset = { ...(this.beforeOriginal ?? this.preset), theme, base: false, reload: this.preset.reload }
            this.beforeOriginal = undefined
        }
    }

    targets: PresetTarget[] = []
    busy = false
    private disposed = false

    @HostBinding('class.content-box') true

    constructor (
        public config: ConfigService,
        public hostApp: HostAppService,
        private app: AppService,
        private platform: PlatformService,
    ) {
        const { toolbarOrder, toolbarHidden } = config.store.ssh
        if (Array.isArray(toolbarOrder)) {
            const rank = (id: string) => toolbarOrder.includes(id) ? toolbarOrder.indexOf(id) : toolbarOrder.length
            this.toolbarItems.sort((a, b) => rank(a.id) - rank(b.id))
        }
        if (Array.isArray(toolbarHidden)) { this.toolbarHidden = new Set(toolbarHidden) }
        const saved = tmuxAppearance(config.store.ssh.tmuxAppearance)
        if (saved) { this.preset = { ...this.preset, ...saved } }
        const spec = X11Socket.resolveDisplaySpec()
        if ('path' in spec) {
            this.defaultX11Display = spec.path
        } else {
            this.defaultX11Display = `${spec.host}:${spec.port}`
        }
        this.refreshTargets()
    }

    ngOnDestroy (): void { this.disposed = true }

    private tabs (): SSHTabComponent[] {
        return this.app.tabs.flatMap(t => t instanceof SplitTabComponent ? t.getAllTabs() : [t])
            .filter((t): t is SSHTabComponent => t instanceof SSHTabComponent && !!t.session?.open && !!t.sshSession?.open)
    }

    refreshTargets (): void {
        if (this.busy) { return }
        const targets: PresetTarget[] = []
        for (const tab of this.tabs()) {
            const session = tab.sshSession!
            const socket = tab.tmuxSocketPath
            if (targets.some(t => t.session === session && t.socket === socket)) { continue }
            const p = session.profile.options
            const label = `${session.authUsername || p.user || '?'}@${p.host}:${p.port || 22} · ${tab.profile.name || 'SSH'} · ${socket || '默认 socket'}`
            targets.push({ tab, session, socket, label, selected: false, result: '' })
        }
        this.targets = targets
    }

    get hasTargets (): boolean { return this.targets.some(t => t.selected) }

    async applyPreset (action: 'install'|'remove'): Promise<void> {
        if (this.busy || !this.hasTargets) { return }
        const targets = this.targets.filter(t => t.selected)
        const options = { ...this.preset }
        this.busy = true
        try {
            const tokens = new Map<PresetTarget, string>()
            const attached = (t: PresetTarget) => this.tabs().includes(t.tab) && t.tab.sshSession === t.session && t.tab.tmuxSocketPath === t.socket
            for (const t of targets) {
                if (this.disposed) { return }
                t.result = '只读预览中…'
                try {
                    if (!attached(t)) { throw new Error('连接已变化') }
                    const plan = await previewTmuxPreset(t.session, options, action, t.socket)
                    t.result = plan.message
                    if (!plan.skip) { tokens.set(t, plan.token) }
                } catch (e) { t.result = '跳过：' + (e instanceof Error ? e.message : '无法预览') }
            }
            if (!tokens.size || this.disposed) { return }
            const result = await this.platform.showMessageBox({
                type: 'warning', message: action === 'install' ? '应用 tmux 预设到所选 SSH 用户？' : '从所选 SSH 用户的主配置移除托管行？',
                detail: targets.map(t => t.label + '：' + t.result).join('\n') + '\n' + (action === 'remove' ? '不删除备份，不终止或重载现有会话。' :
                    `${this.themes.find(t => t.id === options.theme)?.name ?? options.theme} / ${options.labels} / ${options.position}；${options.reload ? '现在刷新外观（影响该 socket 的所有客户端）' : '下次启动 tmux 服务时生效'}。备份已有主配置。` +
                    (options.base ? '新服务还将采用来源机的鼠标、分屏、导航、调整大小等设置。' : '不接管快捷键。') +
                    (options.base && options.theme === 'original' ? '将绑定前缀键 + r 重新加载目标机主配置。' : '')),
                buttons: ['取消', '确认'], defaultId: 0, cancelId: 0,
            })
            if (result.response !== 1 || this.disposed) { return }
            for (const t of targets) {
                if (this.disposed) { break }
                if (!tokens.has(t)) { continue }
                if (!this.tabs().includes(t.tab) || t.tab.sshSession !== t.session || t.tab.tmuxSocketPath !== t.socket) {
                    t.result = '已跳过：连接或 socket 已变化'; continue
                }
                t.result = '正在处理…'
                try {
                    t.result = await FileTransfer.during(t, 'tmux 预设：' + t.label, () => deployTmuxPreset(t.session, options, action, t.socket, tokens.get(t)!))
                } catch (e) { t.result = e instanceof Error ? e.message : '未收到完成回执' }
            }
        } finally { this.busy = false }
    }
}
