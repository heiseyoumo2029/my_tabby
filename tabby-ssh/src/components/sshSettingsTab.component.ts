import { Component, HostBinding, OnDestroy } from '@angular/core'
import { commandSlots } from '../session/shellCommands'
import { X11Socket } from '../session/x11'
import { AppService, ConfigService, FileTransfer, HostAppService, Platform, PlatformService, SplitTabComponent } from 'tabby-core'
import { SSHTabComponent } from './sshTab.component'
import { SSHSession } from '../session/ssh'
import { previewTmuxPreset, deployTmuxPreset, tmuxThemes, TmuxPresetOptions } from '../session/tmuxPresets'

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
})
export class SSHSettingsTabComponent implements OnDestroy {
    commandSlots = commandSlots
    Platform = Platform
    defaultX11Display: string
    themes = tmuxThemes
    preset: TmuxPresetOptions = { theme: 'classic', labels: 'process', position: 'top', processColors: true, reload: false, base: false }
    private beforeOriginal?: TmuxPresetOptions

    selectTheme (theme: string): void {
        if (theme === this.preset.theme) { return }
        if (theme === 'original') {
            this.beforeOriginal = this.preset
            this.preset = { ...this.preset, theme, labels: 'directory', processColors: true, position: 'top', base: false }
        } else {
            // Never carry Original's opt-in key bindings back to another theme.
            this.preset = { ...(this.beforeOriginal ?? this.preset), theme, reload: this.preset.reload }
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
