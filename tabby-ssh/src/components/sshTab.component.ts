import * as russh from 'russh'
import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import colors from 'ansi-colors'
import stripAnsi from 'strip-ansi'
import { debounceTime, merge } from 'rxjs'
import { Component, Injector, HostListener } from '@angular/core'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { Platform, ProfilesService, SplitTabComponent } from 'tabby-core'
import { BaseTerminalTabComponent, ConnectableTerminalTabComponent } from 'tabby-terminal'
import { SSHService } from '../services/ssh.service'
import { KeyboardInteractivePrompt, SSHSession } from '../session/ssh'
import { SSHPortForwardingModalComponent } from './sshPortForwardingModal.component'
import { SSHProfile } from '../api'
import { SSHShellSession } from '../session/shell'
import { SSHMultiplexerService } from '../services/sshMultiplexer.service'
import { SFTPSortDirection, SFTPSortField } from '../session/sftpSort'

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
    sftpPanelVisible = false
    sftpPath = '/'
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
            this.activeKIPrompt = null
        })
    }

    ngOnInit (): void {
        this.subscribeUntilDestroyed(this.hotkeys.hotkey$, hotkey => {
            if (!this.hasFocus) {
                return
            }
            switch (hotkey) {
                case 'home':
                    this.sendInput('\x1bOH' )
                    break
                case 'end':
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

        super.ngOnInit()
        this.subscribeUntilDestroyed(merge(this.alternateScreenActive$, this.focused$, this.resize$).pipe(debounceTime(350)), () => {
            void this.fitTmuxWindow()
        })
        this.destroyed$.subscribe(() => {
            this.disposed = true
            if (this.session && !this.session.open) { void this.session.destroy() }
        })
    }

    private async fitTmuxWindow (): Promise<void> {
        const shell = this.session?.shell
        if (this.fitting || !shell || !this.session?.open || !this.hasFocus || !this.alternateScreenActive ||
            !this.config.store.ssh.autoFitTmuxWindow || !this.sshSession) { return }
        this.fitting = true
        try {
            await this.sshSession.fitTmuxWindow(shell, this.tmuxSocketPath, this.tmuxExecutablePath)
        } catch (error) {
            this.logger.debug('Skipped tmux window fit', error.message)
        } finally {
            this.fitting = false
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

    /**
     * Makes clipboard screenshots available to terminal-based AI clients. The
     * clients already understand image file paths, so the image is copied to the
     * SSH host with SFTP and its remote path is pasted into the active prompt.
     */
    async paste (): Promise<void> {
        const image = this.platform.readClipboardImage()
        if (!image || !this.sshSession) {
            return super.paste()
        }

        const remotePath = `/tmp/tabby-clipboard-${Date.now()}-${Math.random().toString(16).slice(2)}.${image.extension}`
        try {
            const sftp = await this.sshSession.openSFTP()
            await sftp.uploadBuffer(remotePath, image.data)
            this.sendInput(remotePath)
            this.notifications.notice(this.translate.instant(_('Clipboard image uploaded')))
        } catch (error) {
            this.logger.error('Could not upload clipboard image', error)
            this.notifications.error(this.translate.instant(_('Could not upload clipboard image')))
        }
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

        if (this.disposed) {
            // Balance a temporary reference without affecting other tabs.
            this.sshSession.ref()
            this.sshSession.unref()
            await session.destroy()
            return
        }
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
        this.frontend?.focusNow()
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

    async openSFTP (): Promise<void> {
        try {
            this.sftpPath = await this.resolveCurrentWorkingDirectory() ?? this.sftpPath
        } catch (error) {
            this.logger.warn('Could not detect working directory', error)
        }
        setTimeout(() => {
            this.sftpPanelVisible = true
        }, 100)
    }

    @HostListener('click')
    onClick (): void {
        this.sftpPanelVisible = false
    }

    protected isSessionExplicitlyTerminated (): boolean {
        return super.isSessionExplicitlyTerminated() ||
        this.recentInputs.charCodeAt(this.recentInputs.length - 1) === 4 ||
        this.recentInputs.endsWith('exit\r')
    }
}
