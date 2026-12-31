import type { ProjectEntry } from '../session/projects'
import type { PanelLocation, SFTPPanelComponent } from './sftpPanel.component'
import { FileRef, pathLinks, resolveFileRef } from '../session/pathLinks'
import { previewType } from '../session/filePreview'
import { documentCandidates, DocumentKind, remoteDocumentPath } from '../session/recentDocument'
import { DocumentPickerComponent } from './documentPicker.component'
import { SSHComposerComponent } from './sshComposer.component'
import type { SFTPFile, SFTPSession } from '../session/sftp'
import { PaneAttention } from '../session/paneAttention'
import { randomBytes } from 'crypto'
import * as russh from 'russh'
import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import colors from 'ansi-colors'
import stripAnsi from 'strip-ansi'
import { debounceTime, distinctUntilChanged, filter, interval, map, merge, tap } from 'rxjs'
import { Component, Injector, HostBinding, ViewChild } from '@angular/core'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { Platform, ProfilesService, SplitTabComponent } from 'tabby-core'
import { BaseTerminalTabComponent, ConnectableTerminalTabComponent, XTermFrontend } from 'tabby-terminal'
import { SSHService } from '../services/ssh.service'
import { KeyboardInteractivePrompt, SSHSession } from '../session/ssh'
import { SSHPortForwardingModalComponent } from './sshPortForwardingModal.component'
import { SSHProfile } from '../api'
import { SSHShellSession } from '../session/shell'
import { SSHMultiplexerService } from '../services/sshMultiplexer.service'
import { SFTPSortDirection, SFTPSortField } from '../session/sftpSort'

import { commandSlots, commandId, commandInput } from '../session/shellCommands'
import type { SplitLayout, WorkspaceLayout } from './workspaceDivider.component'

/** @hidden */
@Component({
    selector: 'ssh-tab',
    template: `${BaseTerminalTabComponent.template} ${require('./sshTab.component.pug')}`,
    styles: [
        ...BaseTerminalTabComponent.styles,
        require('./sshTab.component.scss'),
    ],
    animations: BaseTerminalTabComponent.animations,
})
export class SSHTabComponent extends ConnectableTerminalTabComponent<SSHProfile> {
    Platform = Platform
    sshSession: SSHSession|null = null
    session: SSHShellSession|null = null
    layout: WorkspaceLayout = 'terminal'
    lastSplit: SplitLayout = 'split'
    @HostBinding('class.terminal-zoom') terminalZoom = false
    readonly terminalShares: Record<SplitLayout, number> = { split: 50, stacked: 50 }

    @HostBinding('class.workspace-split') get splitLayout (): boolean { return this.layout === 'split' || this.layout === 'stacked' }
    @HostBinding('class.workspace-stacked') get stacked (): boolean { return this.layout === 'stacked' }
    @HostBinding('style.--ssh-terminal-track') get terminalTrack (): string { return this.terminalShares[this.lastSplit] + 'fr' }
    @HostBinding('style.--ssh-files-track') get filesTrack (): string { return (100 - this.terminalShares[this.lastSplit]) + 'fr' }
    @HostBinding('class.workspace-files') get fileLayout (): boolean { return this.layout === 'files' }
    private refreshClient = false
    private fitAgain = false
    private heldCommand: string|null = null
    sftpPath = '/'
    recentDirectories: string[] = []
    tmuxSocketPath = ''
    tmuxExecutablePath = ''
    tmuxSelectedPane = ''
    directoryMode: 'auto'|'manual' = 'auto'
    manualWorkingDirectory = ''
    sftpSortField: SFTPSortField = 'name'
    sftpSortDirection: SFTPSortDirection = 'ascending'
    enableToolbar = true
    activeKIPrompt: KeyboardInteractivePrompt|null = null
    private connectingSSH = false
    private disposed = false
    private fitting = false
    copyingPath = false
    private static reconnectingAllSSH = false

    get reconnectingAllSSH (): boolean { return SSHTabComponent.reconnectingAllSSH }

    constructor (
        injector: Injector,
        public ssh: SSHService,
        private ngbModal: NgbModal,
        private profilesService: ProfilesService,
        private sshMultiplexer: SSHMultiplexerService,
    ) {
        super(injector)
        this.sessionChanged$.subscribe(() => {
            this.documentGeneration++
            this.quickDocument = null
            this.recentDirectories = []
            this.stopWatching()
            this.activeKIPrompt = null
            this.layout = 'terminal'
            this.terminalZoom = false
        })
    }

    ngOnInit (): void {
        this.subscribeUntilDestroyed(this.hotkeys.hotkey$, hotkey => {
            if (!this.hasFocus) {
                return
            }
            const slot = commandSlots.find(n => commandId(n) === hotkey)
            if (slot !== undefined) {
                if (this.heldCommand === hotkey || !this.session?.open || this.fileLayout ||
                    this.activeKIPrompt || !document.hasFocus() ||
                    document.activeElement !== this.element.nativeElement.querySelector('.content .xterm-helper-textarea')) { return }
                const data = commandInput(this.config.store.ssh.commands?.[slot])
                if (data) {
                    this.heldCommand = hotkey
                    this.sendInput(data)
                }
                return
            }
            switch (hotkey) {
                case 'ssh-zoom':
                    if (this.heldCommand !== hotkey && !this.ngbModal.hasOpenModals()) {
                        this.heldCommand = hotkey
                        this.toggleZoom()
                    }
                    break
                case 'ssh-compose':
                    queueMicrotask(() => { if (this.hasFocus) { this.openComposer() } })
                    break
                case 'ssh-read-markdown':
                case 'ssh-read-pdf':
                    if (this.heldCommand !== hotkey && !this.activeKIPrompt && !this.ngbModal.hasOpenModals() &&
                        document.activeElement === this.element.nativeElement.querySelector('.content .xterm-helper-textarea')) {
                        this.heldCommand = hotkey
                        void this.readRecentDocument(hotkey === 'ssh-read-pdf' ? 'PDF' : 'Markdown')
                    }
                    break
                case 'ssh-upload-clipboard-image':
                    if (this.heldCommand !== hotkey && this.terminalInputEnabled && document.hasFocus() &&
                        document.activeElement === this.element.nativeElement.querySelector('.content .xterm-helper-textarea')) {
                        this.heldCommand = hotkey
                        void this.uploadClipboardImage()
                    }
                    break
                case 'ssh-reset-input-modes':
                    if (this.terminalInputEnabled) { this.frontend?.resetTerminalModes() }
                    break
                case 'home':
                    if (!this.terminalInputEnabled) { break }
                    this.sendInput('\x1bOH' )
                    break
                case 'end':
                    if (!this.terminalInputEnabled) { break }
                    this.sendInput('\x1bOF' )
                    break
                case 'restart-ssh-session':
                    this.reconnect()
                    break
                case 'launch-winscp':
                    if (this.sshSession) {
                        this.ssh.launchWinSCP(this.sshSession)
                    }
                    break
                case 'open-sftp':
                    this.openSFTP()
                    break
                case 'copy-ssh-current-path':
                    this.copyCurrentPath()
                    break
            }
        })

        this.subscribeUntilDestroyed(this.hotkeys.hotkeyOff$, id => {
            if (this.heldCommand === id) { this.heldCommand = null }
        })
        this.frontendReady$.subscribe(() => {
            // Before generic file linkifiers: an SSH path must not open a local file.
            if (!this.disposed) { this.installPathLinks() }
        })
        super.ngOnInit()
        this.subscribeUntilDestroyed(this.blurred$, () => {
            this.documentGeneration++
            this.inputGeneration++
        })
        const returning = merge(this.focused$.pipe(map(() => true)), this.blurred$.pipe(map(() => false))).pipe(
            distinctUntilChanged(), filter(focused => focused), tap(() => { this.refreshClient = true }),
        )
        const recheck = interval(30000).pipe(filter(() => this.alternateScreenActive))
        this.subscribeUntilDestroyed(merge(this.alternateScreenActive$, returning, this.resize$, recheck).pipe(debounceTime(350)), () => {
            void this.fitTmuxWindow()
        })
        this.destroyed$.subscribe(() => {
            this.stopWatching()
            this.disposed = true
            if (this.session && !this.session.open) { void this.session.destroy() }
        })
    }

    private async fitTmuxWindow (): Promise<void> {
        const shell = this.session?.shell
        if (!shell || !this.session?.open || !this.hasFocus || this.fileLayout || !document.hasFocus() ||
            !this.config.store.ssh.autoFitTmuxWindow || !this.sshSession) { return }
        if (this.fitting) { this.fitAgain = true; return }
        const refresh = this.refreshClient
        this.refreshClient = false
        this.fitting = true
        try {
            await this.sshSession.fitTmuxWindow(shell, this.tmuxSocketPath, this.tmuxExecutablePath, refresh)
        } catch (error) {
            this.logger.debug('Skipped tmux window fit', error.message)
        } finally {
            this.fitting = false
            if (this.fitAgain) { this.fitAgain = false; void this.fitTmuxWindow() }
        }
    }

    async setupOneSession (injector: Injector, profile: SSHProfile, multiplex = true): Promise<SSHSession> {
        let session = await this.sshMultiplexer.getSession(profile)
        if (!multiplex || !session || !profile.options.reuseSession) {
            session = new SSHSession(injector, profile)

            if (profile.options.jumpHost) {
                const jumpConnection = (await this.profilesService.getProfiles()).find(x => x.id === profile.options.jumpHost)

                if (!jumpConnection) {
                    throw new Error(`${profile.options.host}: jump host "${profile.options.jumpHost}" not found in your config`)
                }

                const jumpSession = await this.setupOneSession(
                    this.injector,
                    this.profilesService.getConfigProxyForProfile<SSHProfile>(jumpConnection),
                )

                jumpSession.ref()
                session.willDestroy$.subscribe(() => jumpSession.unref())
                jumpSession.willDestroy$.subscribe(() => {
                    if (session?.open) {
                        session.destroy()
                    }
                })

                if (!(jumpSession.ssh instanceof russh.AuthenticatedSSHClient)) {
                    throw new Error('Jump session is not authenticated yet somehow')
                }

                try {
                    session.jumpChannel = await jumpSession.ssh.openTCPForwardChannel({
                        addressToConnectTo: profile.options.host,
                        portToConnectTo: profile.options.port ?? 22,
                        originatorAddress: '127.0.0.1',
                        originatorPort: 0,
                    })
                } catch (err) {
                    jumpSession.emitServiceMessage(colors.bgRed.black(' X ') + ` Could not set up port forward on ${jumpConnection.name}`)
                    throw err
                }
            }
        }

        this.attachSessionHandler(session.serviceMessage$, msg => {
            msg = msg.replace(/\n/g, '\r\n      ')
            this.write(`\r${colors.black.bgWhite(' SSH ')} ${msg}\r\n`)
        })

        this.attachSessionHandler(session.willDestroy$, () => {
            this.activeKIPrompt = null
        })

        this.attachSessionHandler(session.keyboardInteractivePrompt$, prompt => {
            this.activeKIPrompt = prompt
            setTimeout(() => {
                this.frontend?.scrollToBottom()
            })
        })

        if (!session.open) {
            this.write('\r\n' + colors.black.bgWhite(' SSH ') + ` Connecting to ${session.profile.name}\r\n`)

            this.startSpinner(this.translate.instant(_('Connecting')))

            try {
                await session.start()
            } finally {
                this.stopSpinner()
            }

            this.sshMultiplexer.addSession(session)
        }

        return session
    }

    composerDraft = ''

    openComposer (): void {
        if (this.disposed || this.activeKIPrompt || this.readOnly || !this.session?.open || this.ngbModal.hasOpenModals()) { return }
        this.focusPathTerminal()
        if (!this.hasFocus || this.fileLayout) { return }
        const modal = this.ngbModal.open(SSHComposerComponent, { size: 'lg', backdrop: 'static' })
        modal.componentInstance.tab = this
        modal.hidden.subscribe(() => {
            if (!this.disposed && this.hasFocus && !this.fileLayout && !this.ngbModal.hasOpenModals()) { this.focusPathTerminal() }
        })
    }

    private installPathLinks (): void {
        if (!(this.frontend instanceof XTermFrontend)) { return }
        const terminal = this.frontend.xterm
        const provider = terminal.registerLinkProvider({
            provideLinks: (y, done) => {
                const row = terminal.buffer.active.getLine(y - 1)
                if (!row || !this.config.store.ssh.remotePathLinks) { done(undefined); return }
                const session = this.session
                done(pathLinks(row).map(link => ({
                    text: link.text, range: { start: { x: link.start, y }, end: { x: link.end, y } },
                    activate: event => {
                        if (event.button !== 0 || !(event.ctrlKey || event.metaKey) || session !== this.session ||
                            !this.config.store.ssh.remotePathLinks || this.ngbModal.hasOpenModals()) { return }
                        event.preventDefault()
                        this.zone.run(() => { void this.readFileLink(link.ref) })
                    },
                })))
            },
        })
        this.destroyed$.subscribe(() => provider.dispose())
    }

    private async readFileLink (ref: FileRef): Promise<void> {
        const ssh = this.sshSession, session = this.session
        if (!ssh?.open || !session?.open || !this.hasFocus || this.activeKIPrompt) { return }
        const gen = ++this.documentGeneration
        const live = () => gen === this.documentGeneration && this.hasFocus && !this.disposed &&
            session === this.session && session.open && ssh === this.sshSession && ssh.open
        try {
            let cwd: string|null = null
            if (!ref.path.startsWith('/')) {
                if (this.directoryMode === 'auto' && session.shell && this.frontend?.isAlternateScreenActive()) {
                    // The clicked text can be in an inactive pane. Don't assume the
                    // active directory when the visible window has several roots.
                    const ctx = await ssh.workbench(session.shell, this.tmuxSocketPath, this.tmuxExecutablePath, 'list')
                    if (!live()) { return }
                    const win = ctx.focus.split(':').slice(0, 3).join(':') + ':'
                    const roots = new Set(ctx.panes.filter(p => p.id.startsWith(win)).map(p => p.path))
                    cwd = ctx.path
                    if (roots.size > 1) {
                        const options = [ctx.path, ...Array.from(roots).filter(p => p !== ctx.path)]
                        if (options.length > 8) { throw new Error('当前窗口有多个工作目录，请手动选择 tmux 窗格') }
                        const answer = await this.platform.showMessageBox({ type: 'warning',
                            message: '请选择相对路径的工作目录', detail: ref.path, buttons: ['取消', ...options], defaultId: 0, cancelId: 0 })
                        if (!live() || !answer.response) { return }
                        cwd = options[answer.response - 1]
                    }
                } else { cwd = await this.resolveCurrentWorkingDirectory() }
            }
            const full = resolveFileRef(ref, cwd)
            if (!live()) { return }
            const sftp = await ssh.openSFTP()
            if (!live()) { return }
            const file = await sftp.stat(full)
            if (!live()) { return }
            if (!file.isDirectory && (!file.isRegular || !previewType(file.name))) {
                throw new Error('仅支持目录、代码、Markdown、PDF 和常用图片')
            }
            if (this.layout === 'terminal') { this.setLayout(this.lastSplit) }
            this.quickDocument = { file, sftp, line: ref.line }
        } catch (e) {
            if (live()) { this.notifications.error('不能打开远端路径：' + e.message) }
        }
    }

    @ViewChild('files') filePanel?: SFTPPanelComponent
    pendingProject?: ProjectEntry
    projectMemos: string[] = []
    quickDocument: { file: SFTPFile, sftp: SFTPSession, line?: number, documents?: PanelLocation[] }|null = null

    async restoreProject (entry: ProjectEntry): Promise<void> {
        const shell = this.session, ssh = this.sshSession, generation = this.layoutGeneration
        const live = () => !this.disposed && shell === this.session && ssh === this.sshSession && shell?.open && ssh?.open && generation === this.layoutGeneration
        if (!live() || !ssh || !shell || entry.user && entry.user !== ssh.authUsername ||
            entry.fingerprint && entry.fingerprint !== ssh.serverFingerprint) {
            throw new Error('连接、账号或主机指纹变化，未恢复文件和窗格')
        }
        if (entry.pane && entry.fingerprint && !this.readOnly && shell.shell) {
            try {
                const snapshot = await ssh.workbench(shell.shell, this.tmuxSocketPath, this.tmuxExecutablePath, 'list')
                if (!snapshot.panes.some(p => p.id === entry.pane)) { throw new Error() }
                if (snapshot.focus !== entry.pane && live() && !this.readOnly) {
                    await ssh.workbench(shell.shell, this.tmuxSocketPath, this.tmuxExecutablePath, 'jump', entry.pane)
                }
            } catch { this.notifications.notice('已跳过无法确认的 tmux 窗格：' + this.profile.name) }
        }
        if (!live()) { return }
        this.lastSplit = entry.stacked ? 'stacked' : 'split'
        this.terminalShares[this.lastSplit] = entry.share
        if (entry.layout === 'terminal') { this.setLayout('terminal'); return }
        const sftp = await ssh.openSFTP()
        const folder = await sftp.stat(entry.folder)
        if (!folder.isDirectory) { throw new Error('项目目录已失效') }
        const documents: PanelLocation[] = []
        for (const doc of entry.docs) {
            if (!live()) { return }
            const file = await sftp.stat(doc.path).catch(() => null)
            if (file?.isRegular && previewType(file.name)) {
                documents.push({ file, pinned: doc.pinned, path: doc.path.slice(0, doc.path.lastIndexOf('/')) || '/' })
            }
        }
        if (!live()) { return }
        if (documents.length < entry.docs.length) { this.notifications.notice('部分文档已失效，已跳过') }
        const file = documents.find(d => d.file?.fullPath === entry.active)?.file ?? folder
        this.setLayout(entry.layout)
        this.quickDocument = { file, sftp, documents }
    }
    private documentGeneration = 0
    private readingDocument = false

    private recentScreen (): string {
        if (!(this.frontend instanceof XTermFrontend)) { return '' }
        const buf = this.frontend.xterm.buffer.active
        const lines: string[] = []
        for (let i = Math.max(0, buf.length - 100); i < buf.length; i++) {
            const row = buf.getLine(i)
            if (row?.isWrapped && lines.length) { lines[lines.length - 1] += row.translateToString(true) }
            else if (row) { lines.push(row.translateToString(true)) }
        }
        return lines.join('\n').slice(-16384)
    }

    async readRecentDocument (kind: DocumentKind): Promise<void> {
        const ssh = this.sshSession, session = this.session, shell = session?.shell
        if (this.readingDocument || !ssh?.open || !session?.open || !shell || !this.hasFocus || this.ngbModal.hasOpenModals()) { return }
        const generation = ++this.documentGeneration
        const valid = () => generation === this.documentGeneration && !this.disposed && this.hasFocus &&
            session === this.session && shell === session.shell && session.open && this.sshSession === ssh
        this.readingDocument = true
        try {
            const selection = this.frontend?.getSelection().trim() ?? ''
            const screen = selection ? '' : this.recentScreen()
            const alternate = this.frontend?.isAlternateScreenActive()
            let names = selection ? documentCandidates(selection, true, kind) : []
            let cwd: string|null = null
            if (!selection || names.some(n => !n.startsWith('/'))) {
                try {
                    const ctx = await ssh.markdownContext(shell, this.tmuxSocketPath, this.tmuxExecutablePath, !selection)
                    cwd = ctx.path ?? null
                    if (!selection) { names = documentCandidates(ctx.recent ?? screen, false, kind) }
                } catch {
                    // An unidentified alternate screen might contain several tmux
                    // panes: don't combine their output with another pane's cwd.
                    if (!alternate) {
                        cwd = await session.getWorkingDirectory().catch(() => null)
                        if (!selection) { names = documentCandidates(screen, false, kind) }
                    }
                }
                if (this.directoryMode === 'manual' && this.manualWorkingDirectory.startsWith('/')) { cwd = this.manualWorkingDirectory }
            }
            if (!valid()) { return }
            const pick = async (choices: string[], hint: string, initial: string) => {
                const modal = this.ngbModal.open(DocumentPickerComponent)
                const view: DocumentPickerComponent = modal.componentInstance
                view.kind = kind
                view.context = (ssh.authUsername || this.profile.options.user || '') + '@' + this.profile.options.host + ' · ' + (cwd || '工作目录未知')
                view.hint = hint
                view.candidates = choices
                view.value = initial
                return await modal.result.catch(() => null) as string|null
            }
            let name: string|null = names.length === 1 ? names[0] : await pick(names,
                names.length ? '找到多个文档，最近的排在前面。' : '没有识别到文档。可输入远端 ' + kind + ' 文件的绝对路径。', names[0] || '')
            if (!name || !valid()) { return }
            const sftp = await ssh.openSFTP()
            while (name && valid()) {
                const full = remoteDocumentPath(name, cwd, kind)
                if (full) {
                    const file = await sftp.stat(full).catch(() => null)
                    if (!valid()) { return }
                    if (file?.isRegular) {
                        if (this.layout === 'terminal') { this.setLayout(this.lastSplit) }
                        this.quickDocument = { file, sftp }
                        return
                    }
                }
                name = await pick([], full ? '找不到或不能读取该普通文件；请核对路径。' : '无法确认相对路径，请输入绝对路径。', full || name)
            }
        } catch (error) {
            if (valid()) { this.notifications.error('不能打开 ' + kind + '：' + error.message) }
        } finally { this.readingDocument = false }
    }

    readonly watches = new Map<string, {
        started: number, pinned: boolean, remark: string, finished?: boolean
        muted: boolean, note: string, inspectPrompt: boolean, waiting: boolean, bell: () => void, stop: () => void
    }>()
    get watching (): boolean { return this.watches.size > 0 }
    private watchGeneration = 0
    private watchBell?: { unsubscribe (): void }
    private attentionId = ''

    stopWatching (id?: string): void {
        if (!id) { this.watchGeneration++ }
        for (const [key, watch] of this.watches) {
            if (!id || id === key) {
                watch.stop()
                this.watches.delete(key)
            }
        }
        if (!this.watching) {
            this.watchBell?.unsubscribe()
            this.watchBell = undefined
        }
        if (!id || id === this.attentionId) { this.attention = null }
    }

    async watchCurrentPane (requested?: string): Promise<void> {
        const ssh = this.sshSession, shell = this.session?.shell
        if (!ssh || !shell) { return }
        const gen = this.watchGeneration, socket = this.tmuxSocketPath, exe = this.tmuxExecutablePath
        const attached = () => gen === this.watchGeneration && !this.disposed && this.session?.shell === shell &&
            this.sshSession === ssh && this.tmuxSocketPath === socket && this.tmuxExecutablePath === exe
        try {
            const id = requested ?? await ssh.bindWatch(shell, socket, exe)
            if (!attached() || this.watches.has(id)) { return }
            if (this.watches.size >= 8) { throw new Error('一个标签最多同时关注 8 个窗格') }
            const tracker = new PaneAttention(id, Date.now())
            let timer: ReturnType<typeof setTimeout>|undefined
            const watch = { muted: false, note: '', inspectPrompt: false, waiting: false, started: Date.now(),
                pinned: false, remark: '', finished: undefined as boolean|undefined,
                bell: () => notify('当前 tmux 客户端响铃'), stop: () => clearTimeout(timer) }
            this.watches.set(id, watch)
            const valid = () => this.watches.get(id) === watch && attached()
            const visit = async () => {
                if (!valid() || !this.hasFocus) { return }
                if (this.attentionId === id) { this.attention = null }
                this.setLayout('terminal')
                if (this.readOnly) { return }
                try {
                    if ((await this.platform.showMessageBox({ type: 'warning', message: '定位到关注的 tmux 窗格 ' + id.split(':')[3] + '？',
                        detail: '同一 tmux 会话或窗口的其他客户端也可能看到切换。', buttons: ['取消', '定位'], defaultId: 0, cancelId: 0 })).response === 1 &&
                        valid() && this.hasFocus && !this.readOnly) {
                        await ssh.workbench(shell, socket, exe, 'jump', id)
                    }
                } catch (e) { this.notifications.error(e.message) }
            }
            const notify = (note: string) => {
                if (!valid()) { return }
                watch.note = note
                if (watch.muted || (this.attention && note.includes('安静'))) { return }
                this.zone.run(() => {
                    const label = this.profile.options.host + ' · ' + (watch.remark || id.split(':')[3]) + ' · ' + note
                    this.attentionId = id
                    this.attention = { label, visit }
                    this.notifications.notice(label)
                    if (this.config.store.ssh.taskNotifications && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
                        try {
                            const popup = new Notification('Tabby · tmux', { body: label })
                            popup.onclick = () => this.zone.run(() => {
                                if (!valid()) { return }
                                this.app.selectTab(this.parent ?? this)
                                this.focusPathTerminal()
                                void visit()
                            })
                        } catch { /* The in-app badge remains available. */ }
                    }
                })
            }
            // Attribute a terminal bell once even when several panes are being watched.
            if (!this.watchBell) {
                let lastBell = 0
                this.watchBell = this.frontend?.bell$.subscribe(async () => {
                    if (!attached() || Date.now() - lastBell < 5000) { return }
                    lastBell = Date.now()
                    try {
                        const current = await ssh.bindWatch(shell, socket, exe)
                        if (attached()) { this.watches.get(current)?.bell() }
                    } catch { /* An unbound bell is not actionable. */ }
                })
            }
            const poll = async () => {
                if (!valid()) {
                    if (this.watches.get(id) === watch) { this.stopWatching(id) }
                    return
                }
                try {
                    const sample = await ssh.queryTmux(undefined, socket, exe, id)
                    if (this.watches.get(id) !== watch) { return }
                    const note = tracker.sample(sample, Date.now())
                    if (note) { notify(note) }
                    if (watch.inspectPrompt && valid()) {
                        try {
                            const state = await ssh.workbench(shell, socket, exe, 'prompt', id)
                            if (valid() && watch.inspectPrompt) {
                                if (state.waiting && !watch.waiting) { notify('疑似等待确认，请查看窗格') }
                                if (!state.waiting && state.finished && watch.finished === false) { notify('检测到完成提示，请核对结果') }
                                watch.finished = !!state.finished
                                watch.waiting = !!state.waiting
                                if (!watch.waiting && watch.note.startsWith('疑似')) { watch.note = '' }
                            }
                        } catch {
                            watch.inspectPrompt = watch.waiting = false
                            watch.finished = undefined
                            watch.note = '提示识别不可用，已恢复仅元数据'
                        }
                    }
                    if (this.watches.get(id) !== watch) { return }
                    timer = setTimeout(() => { void poll() }, 5000)
                } catch (e) {
                    if (this.watches.get(id) === watch) {
                        if (!watch.muted) { this.notifications.notice('关注结束：' + String(e.message).slice(0, 100)) }
                        this.stopWatching(id)
                    }
                }
            }
            await poll()
        } catch (e) {
            if (attached()) { this.notifications.error('未开始关注：' + e.message) }
        }
    }
    private uploadingImage = false
    private inputGeneration = 0

    toggleObservation (): void {
        this.multifocus.cancel()
        this.inputGeneration++
        this.readOnly = !this.readOnly
        this.focusPathTerminal()
    }

    async paste (): Promise<void> {
        if (this.readOnly) { return }
        const text = this.platform.readClipboard()
        if (text) { return super.paste(text) }
        return this.uploadClipboardImage(false)
    }

    async uploadClipboardImage (explicit = true): Promise<void> {
        const mode = this.config.store.ssh.imagePasteMode
        if (!explicit && mode === 'text') { return }
        const session = this.sshSession
        const shell = this.session
        if (this.uploadingImage || !shell?.open || !session?.open) { return }
        const generation = this.inputGeneration
        // Normal paste also runs on sibling panes in broadcast mode. Never
        // send a screenshot to an unfocused pane, even on the same connection.
        const active = () => generation === this.inputGeneration && !this.disposed && this.hasFocus &&
            this.terminalInputEnabled && !this.ngbModal.hasOpenModals() && this.config.store.ssh.imagePasteMode === mode &&
            shell === this.session && shell.open && session === this.sshSession && session.open
        if (!active()) { return }
        this.uploadingImage = true
        try {
            const image = this.platform.readClipboardImage()
            if (!image?.data.length) {
                if (explicit) { this.notifications.notice('剪贴板里没有图片') }
                return
            }
            const remotePath = '/tmp/tabby-clipboard-' + randomBytes(16).toString('hex') + '.png'
            if (mode !== 'smart') {
                const options = session.profile.options
                const target = (session.authUsername || options.user || '?') + '@' + options.host + ':' + (options.port || 22)
                const result = await this.platform.showMessageBox({ type: 'warning', message: '上传剪贴板图片到 ' + target + '？',
                    detail: remotePath + '（只插入路径，不执行）', buttons: ['取消', '上传图片'], defaultId: 0, cancelId: 0 })
                if (result.response !== 1 || !active()) { return }
            }
            const sftp = await session.openSFTP()
            if (!active()) { return }
            await sftp.uploadBuffer(remotePath, image.data)
            const insert = active()
            if (insert) { this.sendInput(remotePath) }
            this.notifications.notice((insert ? '图片已上传：' : '图片已上传，未插入路径：') + remotePath)
        } catch (error) {
            this.notifications.error('图片上传失败：' + error.message)
        } finally { this.uploadingImage = false }
    }

    protected onSessionDestroyed (): void {
        if (this.frontend) {
            // Session was closed abruptly
            this.write('\r\n' + colors.black.bgWhite(' SSH ') + ` ${this.sshSession?.profile.options.host}: session closed\r\n`)

            super.onSessionDestroyed()
        }
    }

    private async initializeSessionMaybeMultiplex (multiplex = true): Promise<void> {
        this.sshSession = await this.setupOneSession(this.injector, this.profile, multiplex)
        const session = new SSHShellSession(this.injector, this.sshSession, this.profile)

        await this.terminalOutputIdle()
        if (this.disposed) {
            // Balance a temporary reference without affecting other tabs.
            this.sshSession.ref()
            this.sshSession.unref()
            await session.destroy()
            return
        }
        this.frontend?.resetTerminalModes()
        this.setSession(session)
        this.attachSessionHandler(session.serviceMessage$, msg => {
            // Once a shell is attached, local diagnostics must not change its
            // cursor or screen (including during an asynchronous tmux redraw).
            this.logger.info(stripAnsi(msg))
            if (this.hasFocus) { this.notifications.info(stripAnsi(msg)) }
        })

        await session.start(this.size)

        if (this.session !== session || this.disposed) { return }
        this.session?.resize(this.size.columns, this.size.rows)
    }

    async initializeSession (): Promise<void> {
        if (this.connectingSSH) {
            return
        }
        this.connectingSSH = true
        try {
            await super.initializeSession()
            try {
                await this.initializeSessionMaybeMultiplex(true)
            } catch {
                if (this.disposed) { return }
                try {
                    await this.initializeSessionMaybeMultiplex(false)
                } catch (e) {
                    console.error('SSH session initialization failed', e)
                    this.write(colors.black.bgRed(' X ') + ' ' + colors.red(e.message) + '\r\n')
                    return
                }
            }
        } finally {
            this.connectingSSH = false
            const entry = this.pendingProject
            this.pendingProject = undefined
            if (entry && this.session?.open && !this.disposed) {
                void this.restoreProject(entry).catch(e => this.notifications.error('项目恢复失败：' + e.message))
            }
        }
    }

    showPortForwarding (): void {
        const modal = this.ngbModal.open(SSHPortForwardingModalComponent).componentInstance as SSHPortForwardingModalComponent
        modal.session = this.sshSession!
    }

    copyConnectionDetail (detail: 'host'|'port'|'address'): void {
        const host = this.profile.options.host
        const port = String(this.profile.options.port ?? 22)
        const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
        const text = detail === 'host' ? host : detail === 'port' ? port : `${formattedHost}:${port}`
        this.platform.setClipboard({ text })
    }

    resolveCurrentWorkingDirectory = async (): Promise<string|null> => {
        if (this.directoryMode === 'manual') {
            if (this.manualWorkingDirectory) {
                if (!this.manualWorkingDirectory.startsWith('/') || this.manualWorkingDirectory.includes('\0')) {
                    throw new Error(this.translate.instant(_('Enter an absolute destination directory')))
                }
                return this.manualWorkingDirectory
            }
            if (this.tmuxSelectedPane && this.sshSession) {
                const cwd = (await this.sshSession.queryTmux(this.tmuxSelectedPane, this.tmuxSocketPath, this.tmuxExecutablePath)).replace(/\n$/, '')
                return cwd.startsWith('/') ? cwd : null
            }
            return null
        }
        const shell = this.session
        if (!shell?.open || !shell.shell) { return null }
        try {
            const cwd = await this.sshSession?.queryCurrentWorkingDirectory(this.tmuxSocketPath, this.tmuxExecutablePath, shell.shell)
            if (shell !== this.session || !shell.open) { return null }
            return cwd ?? await shell.getWorkingDirectory()
        } catch (error) {
            if (shell !== this.session || !shell.open) { return null }
            if (error.allowReport) {
                const report = await shell.getWorkingDirectory()
                if (report?.startsWith('/') && !report.includes('\0')) { return report }
            }
            throw error
        }
    }

    focusPathTerminal (): void {
        // Toolbar clicks do not bubble to the split container. Transfer logical
        // focus as well as DOM focus before any remote directory lookup starts.
        if (this.parent instanceof SplitTabComponent && this.parent.getFocusedTab() !== this) {
            this.parent.focus(this)
        }
        if (!this.fileLayout) { this.frontend?.focusNow() }
    }

    finishPathEdit (event: KeyboardEvent): void {
        if (event.isComposing) { return }
        event.preventDefault()
        event.stopPropagation()
        this.focusPathTerminal()
    }

    async copyCurrentPath (): Promise<void> {
        if (this.copyingPath) { return }
        this.copyingPath = true
        const shell = this.session
        try {
            const cwd = await this.resolveCurrentWorkingDirectory()
            if (!this.hasFocus || !document.hasFocus() || shell !== this.session || this.disposed) { return }
            if (!cwd || !cwd.startsWith('/')) {
                this.notifications.error(this.translate.instant(_('Working directory is not available; enable shell directory reporting or select a tmux pane')))
                return
            }
            this.platform.setClipboard({ text: cwd })
            this.notifications.notice(this.translate.instant(_('Copied')))
        } catch (error) {
            this.notifications.error(`${this.translate.instant(_('Could not detect working directory'))}: ${error.message}`)
        } finally {
            this.copyingPath = false
        }
    }

    async reconnectAllSSH (): Promise<void> {
        if (this.reconnectingAllSSH) {
            return
        }
        SSHTabComponent.reconnectingAllSSH = true
        const tabs = this.app.tabs.flatMap(tab => tab instanceof SplitTabComponent ? tab.getAllTabs() : [tab])
            .filter((tab): tab is SSHTabComponent => tab instanceof SSHTabComponent)
        let failed = 0
        let attempted = 0
        try {
            const response = await this.platform.showMessageBox({
                type: 'warning',
                message: this.translate.instant(_('Choose which SSH tabs to reconnect. Reconnecting all will interrupt active shell sessions.')),
                buttons: [
                    this.translate.instant(_('Reconnect disconnected only')),
                    this.translate.instant(_('Reconnect all')),
                    this.translate.instant(_('Cancel')),
                ],
                defaultId: 0,
                cancelId: 2,
            })
            if (response.response !== 0 && response.response !== 1) {
                return
            }
            const disconnectedOnly = response.response === 0
            for (const tab of tabs) {
                const stillOpen = this.app.tabs.some(top => top === tab || top instanceof SplitTabComponent && top.getAllTabs().includes(tab))
                if (!stillOpen || tab.connectingSSH || (disconnectedOnly && tab.session?.open)) {
                    continue
                }
                attempted++
                try {
                    await tab.reconnect()
                    if (!tab.session?.open) {
                        failed++
                    }
                } catch (error) {
                    failed++
                    this.logger.error('Could not reconnect SSH tab', error)
                }
            }
        } finally {
            SSHTabComponent.reconnectingAllSSH = false
        }
        if (failed) {
            this.notifications.error(this.translate.instant(_('Some SSH tabs could not be reconnected')))
        } else if (attempted) {
            this.notifications.notice(this.translate.instant(_('SSH tabs reconnected')))
        } else {
            this.notifications.notice(this.translate.instant(_('No SSH tabs need reconnection')))
        }
    }

    async canClose (): Promise<boolean> {
        if (!this.session?.open) {
            return true
        }
        if (!(this.profile.options.warnOnClose ?? this.config.store.ssh.warnOnClose)) {
            return true
        }
        return (await this.platform.showMessageBox(
            {
                type: 'warning',
                message: this.translate.instant(_('Disconnect from {host}?'), this.profile.options),
                buttons: [
                    this.translate.instant(_('Disconnect')),
                    this.translate.instant(_('Do not close')),
                ],
                defaultId: 0,
                cancelId: 1,
            },
        )).response === 0
    }

    get terminalInputEnabled (): boolean {
        return !this.readOnly && !this.activeKIPrompt && !this.fileLayout && (!this.splitLayout || !document.activeElement?.closest('sftp-panel, ssh-workspace-divider'))
    }

    activateFiles (event: Event): void {
        if (this.parent instanceof SplitTabComponent && this.parent.getFocusedTab() !== this) {
            (event.currentTarget as HTMLElement).focus()
            this.parent.focus(this)
        }
    }

    openSFTP (): void { this.setLayout(this.lastSplit) }

    toggleZoom (): void {
        if (this.terminalZoom) { this.terminalZoom = false; this.focusPathTerminal(); return }
        if (this.fileLayout) { this.setLayout(this.lastSplit); return }
        if (this.splitLayout) {
            if (this.element.nativeElement.querySelector('sftp-panel')?.contains(document.activeElement)) {
                this.setLayout('files')
            } else {
                this.terminalZoom = true
                this.focusPathTerminal()
            }
        } else if (this.parent instanceof SplitTabComponent && this.parent.getAllTabs().length > 1) {
            this.parent.maximize(this.parent.getMaximizedTab() ? null : this)
        }
    }

    private layoutGeneration = 0
    setLayout (layout: WorkspaceLayout): void {
        this.layoutGeneration++
        this.terminalZoom = false
        this.quickDocument = null
        this.documentGeneration++
        if (layout !== 'terminal' && !this.session?.open) { return }
        if (layout === 'stacked' || layout === 'split') { this.lastSplit = layout }
        this.layout = layout
        if (layout === 'terminal') {
            // In files-only mode the textarea is still hidden until the view updates.
            requestAnimationFrame(() => {
                if (this.hasFocus && this.layout === 'terminal' && !this.disposed) { this.focusPathTerminal() }
            })
        } else {
            // Wait for Angular to mount the file pane; never steal focus after a tab switch.
            requestAnimationFrame(() => {
                if (this.hasFocus && this.layout === layout && !this.disposed) {
                    this.element.nativeElement.querySelector('sftp-panel')?.focus()
                }
            })
        }
    }

    protected isSessionExplicitlyTerminated (): boolean {
        return super.isSessionExplicitlyTerminated() ||
        this.recentInputs.charCodeAt(this.recentInputs.length - 1) === 4 ||
        this.recentInputs.endsWith('exit\r')
    }
}
