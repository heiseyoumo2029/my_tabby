import { Bindings, captureKeys, keyConflicts, keyPlans } from '../session/shortcutPlans'
import { Component, ElementRef, Injectable, OnDestroy } from '@angular/core'
import { NgbActiveModal, NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { ConfigService, HotkeysService, NotificationsService, PlatformService, TerminalColorScheme, ToolbarButton, ToolbarButtonProvider } from 'tabby-core'
import { tmuxTerminalScheme, tmuxThemes, TmuxTheme } from 'tabby-terminal'

type Slot = 'colorScheme'|'lightColorScheme'
const favorites = ['clear', 'nord', 'paper']

@Injectable()
export class ThemeShortcuts extends ToolbarButtonProvider {
    busy = false
    private previous?: { slot: Slot, scheme: TerminalColorScheme, applied: TerminalColorScheme }

    constructor (private config: ConfigService, private platform: PlatformService, private dialogs: NgbModal,
        private notices: NotificationsService, keys: HotkeysService) {
        super()
        keys.hotkey$.subscribe(id => {
            if (id === 'ssh-colors') { queueMicrotask(() => this.open()); return }
            const match = /^ssh-color-([123])$/.exec(id)
            if (match && !this.dialogs.hasOpenModals()) {
                void this.apply(this.presets[Number(match[1]) - 1])
            }
        })
    }

    provide (): ToolbarButton[] {
        return [{
            weight: 9, title: '终端配色与快捷键',
            icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3a9 9 0 1 0 0 18c3 0 1-3 1-4s1-2 3-2h2c5 0 4-12-6-12Z"/><circle cx="7" cy="12" r="1"/><circle cx="10" cy="8" r="1"/><circle cx="15" cy="8" r="1"/></svg>',
            click: () => this.open(),
        }]
    }

    open (): void {
        if (!this.dialogs.hasOpenModals()) { this.dialogs.open(ThemePickerComponent, { size: 'lg' }) }
    }

    get slot (): Slot {
        const mode = this.config.store.appearance.colorSchemeMode
        return (mode === 'auto' ? this.platform.getTheme() : mode) === 'light' ? 'lightColorScheme' : 'colorScheme'
    }

    get current (): TerminalColorScheme { return this.config.store.terminal[this.slot] }
    get canUndo (): boolean { return this.previous?.slot === this.slot && this.previous.applied === this.current }

    get presets (): TmuxTheme[] {
        const saved = this.config.store.ssh.colorPresets
        return favorites.map((id, i) => tmuxThemes.find(t => Array.isArray(saved) && t.id === saved[i]) ?? tmuxThemes.find(t => t.id === id)!)
    }

    async pin (index: number, theme: TmuxTheme): Promise<void> {
        if (this.busy) { return }
        const ssh = this.config.store.ssh
        const before = ssh.colorPresets
        const ids = this.presets.map(t => t.id)
        ids[index] = theme.id
        this.busy = true
        ssh.colorPresets = ids
        try {
            await this.config.save()
            this.notices.notice('已保存快捷位 ' + (index + 1) + ' · ' + theme.name)
        } catch {
            if (ssh.colorPresets === ids) { ssh.colorPresets = before }
            this.notices.error('快捷位保存失败')
        } finally { this.busy = false }
    }

    async apply (theme: TmuxTheme|null): Promise<boolean> {
        if (this.busy || (!theme && !this.canUndo)) { return false }
        const terminal = this.config.store.terminal
        const slot = this.slot
        const scheme = terminal[slot]
        const applied = theme ? tmuxTerminalScheme(theme) : this.previous!.scheme
        if (theme && JSON.stringify(scheme) === JSON.stringify(applied)) { return true }
        this.busy = true
        terminal[slot] = applied
        try {
            await this.config.save()
            this.previous = theme ? { slot, scheme, applied } : undefined
            this.notices.notice('本机终端 · ' + applied.name)
            return true
        } catch {
            if (terminal[slot] === applied) { terminal[slot] = scheme }
            this.notices.error('终端配色保存失败')
            return false
        } finally { this.busy = false }
    }
}

@Component({
    selector: 'ssh-theme-picker',
    templateUrl: './themePicker.component.pug',
    styleUrls: ['./themePicker.component.scss'],
})
export class ThemePickerComponent implements OnDestroy {
    query = ''
    results = tmuxThemes
    selection: TmuxTheme|undefined
    plans = Object.keys(keyPlans)
    plan = ''
    changes: string[] = []
    conflicts: string[] = []
    blocked = false
    busy = false
    message = ''
    readonly shortcuts = ['ssh-colors', 'ssh-projects', 'ssh-dual', 'ssh-zoom', 'ssh-read-pdf', 'ssh-read-markdown', 'ssh-jump', 'ssh-project-search', ...Array.from({length:9}, (_,i) => 'ssh-pane-slot-' + (i+1)), 'ssh-tmux-tree', 'ssh-tasks', 'ssh-recent', 'ssh-next-task', 'ssh-capture', 'ssh-journal', 'ssh-hosts', 'ssh-compose', 'ssh-upload-clipboard-image', 'ssh-tmux-copy', 'ssh-repair']

    constructor (public modal: NgbActiveModal, public colors: ThemeShortcuts, private keys: HotkeysService,
        private config: ConfigService, private host: ElementRef<HTMLElement>) {
        this.selection = tmuxThemes.find(t => 'tmux · ' + t.name === colors.current.name) ?? colors.presets[0]
    }

    ngOnInit (): void { this.keys.disable(); this.previewKeys('') }
    ngOnDestroy (): void { this.keys.enable() }

    label (id: string): string { return this.keys.getHotkeyDescription(id)?.name ?? id }
    get hasBackup (): boolean { return !!this.config.store.ssh.shortcutBackup }

    private candidate (plan: string): Bindings {
        if (!plan) { return captureKeys(this.config.store.hotkeys) }
        return plan === '上次自定义' ? captureKeys(this.config.store.ssh.shortcutBackup, this.config.store.hotkeys) : keyPlans[plan]
    }

    previewKeys (plan: string): void {
        this.plan = plan
        this.message = ''
        this.changes = []
        this.blocked = false
        try {
            const next = this.candidate(plan)
            const { hotkeys, terminal } = this.config.store
            this.conflicts = keyConflicts(hotkeys, terminal.commandMemo, next)
            if (plan) {
                const existing = keyConflicts(hotkeys, terminal.commandMemo, captureKeys(hotkeys))
                this.blocked = this.conflicts.some(c => !existing.includes(c))
                this.changes = Object.keys(next).filter(id => JSON.stringify(hotkeys[id]) !== JSON.stringify(next[id]))
                    .map(id => this.label(id) + '：' + this.binding(id) + ' → ' + (next[id].map(k => Array.isArray(k) ? k.join(' → ') : k).join(' / ') || '未绑定'))
            }
        } catch { this.message = '无效的自定义键位，未修改配置' }
    }

    async applyKeys (): Promise<void> {
        if (this.busy || !this.plan) { return }
        this.previewKeys(this.plan)
        if (!this.changes.length || this.blocked) { return }
        const { hotkeys, ssh } = this.config.store
        const saved = ssh.shortcutBackup
        const before = captureKeys(hotkeys)
        const next = this.candidate(this.plan)
        this.busy = true
        try {
            if (!saved || this.plan === '上次自定义') { ssh.shortcutBackup = this.plan === '上次自定义' ? null : before }
            Object.assign(hotkeys, next)
            await this.config.save()
            this.previewKeys('')
            this.message = '快捷键已保存'
        } catch {
            Object.assign(hotkeys, before)
            ssh.shortcutBackup = saved
            this.message = '保存失败，已恢复原键位'
        } finally { this.busy = false }
    }
    binding (id: string): string {
        const value = this.config.store.hotkeys[id]
        const keys = Array.isArray(value) ? value : [value]
        return keys.map(k => Array.isArray(k) ? k.join(' → ') : k).filter(Boolean).join(' / ') || '未绑定'
    }

    filter (query: string): void {
        this.query = query
        this.results = tmuxThemes.filter(t => (t.name.toLowerCase() + (t.light ? ' 浅色' : ' 深色')).includes(query.trim().toLowerCase()))
        this.select(this.results[0])
    }

    select (theme?: TmuxTheme): void {
        this.selection = theme
        requestAnimationFrame(() => this.host.nativeElement.querySelector('.chosen')?.scrollIntoView({ block: 'nearest' }))
    }

    navigate (event: KeyboardEvent): void {
        if (event.isComposing || event.keyCode === 229 || !this.selection) { return }
        if (event.key === 'Enter') {
            event.preventDefault()
            if (!event.repeat) { void this.apply(this.selection) }
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            const n = this.results.length
            this.select(this.results[(this.results.indexOf(this.selection) + (event.key === 'ArrowDown' ? 1 : -1) + n) % n])
        }
    }

    async apply (theme: TmuxTheme|null): Promise<void> {
        if (await this.colors.apply(theme)) { this.modal.close() }
    }
}
