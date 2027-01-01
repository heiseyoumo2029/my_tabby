import * as fs from 'mz/fs'
import * as crypto from 'crypto'
import colors from 'ansi-colors'
import stripAnsi from 'strip-ansi'
import * as shellQuote from 'shell-quote'
import { Injector } from '@angular/core'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { ConfigService, FileProvidersService, NotificationsService, PromptModalComponent, LogService, Logger, TranslateService, Platform, HostAppService } from 'tabby-core'
import { Socket } from 'net'
import { Subject, Observable } from 'rxjs'
import { HostKeyPromptModalComponent } from '../components/hostKeyPromptModal.component'
import { PasswordStorageService } from '../services/passwordStorage.service'
import { SSHKnownHostsService } from '../services/sshKnownHosts.service'
import { SFTPSession } from './sftp'
import { SSHAlgorithmType, SSHProfile, AutoPrivateKeyLocator, PortForwardType } from '../api'
import { ForwardedPort } from './forwards'
import { X11Socket } from './x11'
import { supportedAlgorithms } from '../algorithms'
import * as russh from 'russh'
import { WORKING_DIRECTORY_PROBE } from './workingDirectoryProbe'
import { WORKBENCH_PROBE } from './workbenchProbe'
import type { WorkAction, WorkSnapshot } from './workbench'

const WINDOWS_OPENSSH_AGENT_PIPE = '\\\\.\\pipe\\openssh-ssh-agent'

export interface Prompt {
    prompt: string
    echo?: boolean
}

type AuthMethod = {
    type: 'none'|'prompt-password'|'hostbased'
} | {
    type: 'keyboard-interactive',
    savedPassword?: string
} | {
    type: 'saved-password',
    password: string
} | {
    type: 'publickey'
    name: string
    contents: Buffer
} | ({
    type: 'agent',
    publicKey?: russh.SshPublicKey
} & ({
    kind: 'unix-socket',
    path: string
} | {
    kind: 'named-pipe',
    path: string
} | {
    kind: 'pageant',
}))

function sshAuthTypeForMethod (m: AuthMethod): string {
    switch (m.type) {
        case 'none': return 'none'
        case 'hostbased': return 'hostbased'
        case 'prompt-password': return 'password'
        case 'saved-password': return 'password'
        case 'keyboard-interactive': return 'keyboard-interactive'
        case 'publickey': return 'publickey'
        case 'agent': return 'publickey'
    }
}

export class KeyboardInteractivePrompt {
    readonly responses: string[] = []

    private _resolve: (value: string[]) => void
    private _reject: (reason: any) => void
    readonly promise = new Promise<string[]>((resolve, reject) => {
        this._resolve = resolve
        this._reject = reject
    })

    constructor (
        public name: string,
        public instruction: string,
        public prompts: Prompt[],
    ) {
        this.responses = new Array(this.prompts.length).fill('')
    }

    isAPasswordPrompt (index: number): boolean {
        return this.prompts[index].prompt.toLowerCase().includes('password') && !this.prompts[index].echo
    }

    respond (): void {
        this._resolve(this.responses)
    }

    reject (): void {
        this._reject(new Error('Keyboard-interactive auth rejected'))
    }
}

export class SSHSession {
    shell?: russh.Channel
    ssh: russh.SSHClient|russh.AuthenticatedSSHClient
    sftp?: russh.SFTP
    private sftpOpening?: Promise<russh.SFTP>
    private fileSession?: SFTPSession
    forwardedPorts: ForwardedPort[] = []
    jumpChannel: russh.NewChannel|null = null
    savedPassword?: string
    get serviceMessage$ (): Observable<string> { return this.serviceMessage }
    get keyboardInteractivePrompt$ (): Observable<KeyboardInteractivePrompt> { return this.keyboardInteractivePrompt }
    get willDestroy$ (): Observable<void> { return this.willDestroy }

    serverFingerprint = ''
    activePrivateKey: russh.KeyPair|null = null
    authUsername: string|null = null

    open = false

    private logger: Logger
    private shellStartQueue = Promise.resolve()
    private shellsStarted = 0
    private shellIdentities = new WeakMap<russh.Channel, Promise<string|null>>()
    private destroying = false
    private refCount = 0
    private allAuthMethods: AuthMethod[] = []
    private serviceMessage = new Subject<string>()
    private keyboardInteractivePrompt = new Subject<KeyboardInteractivePrompt>()
    private willDestroy = new Subject<void>()

    private passwordStorage: PasswordStorageService
    private ngbModal: NgbModal
    private hostApp: HostAppService
    private notifications: NotificationsService
    private fileProviders: FileProvidersService
    private config: ConfigService
    private translate: TranslateService
    private knownHosts: SSHKnownHostsService
    private privateKeyImporters: AutoPrivateKeyLocator[]
    private previouslyDisconnected = false

    constructor (
        private injector: Injector,
        public profile: SSHProfile,
    ) {
        this.logger = injector.get(LogService).create(`ssh-${profile.options.host}-${profile.options.port}`)

        this.passwordStorage = injector.get(PasswordStorageService)
        this.ngbModal = injector.get(NgbModal)
        this.hostApp = injector.get(HostAppService)
        this.notifications = injector.get(NotificationsService)
        this.fileProviders = injector.get(FileProvidersService)
        this.config = injector.get(ConfigService)
        this.translate = injector.get(TranslateService)
        this.knownHosts = injector.get(SSHKnownHostsService)
        this.privateKeyImporters = injector.get(AutoPrivateKeyLocator, [])

        this.willDestroy$.subscribe(() => {
            for (const port of this.forwardedPorts) {
                port.stopLocalListener()
            }
        })
    }

    private addPublicKeyAuthMethod (name: string, contents: Buffer) {
        this.allAuthMethods.push({
            type: 'publickey',
            name,
            contents,
        })
    }

    async init (): Promise<void> {
        this.allAuthMethods = [{ type: 'none' }]
        if (!this.profile.options.auth || this.profile.options.auth === 'publicKey') {
            if (this.profile.options.privateKeys.length) {
                for (let pk of this.profile.options.privateKeys) {
                    // eslint-disable-next-line @typescript-eslint/init-declarations
                    let contents: Buffer
                    pk = pk.replace('%h', this.profile.options.host)
                    pk = pk.replace('%r', this.profile.options.user)
                    try {
                        contents = await this.fileProviders.retrieveFile(pk)
                    } catch (error) {
                        this.emitServiceMessage(colors.bgYellow.yellow.black(' ! ') + ` Could not load private key ${pk}: ${error}`)
                        continue
                    }

                    // If the file parses as a public key, it was likely a .pub file
                    // mistakenly configured in the privateKeys list. In that case,
                    // skip it here and warn the user instead of treating it as a
                    // private key.
                    try {
                        russh.parsePublicKey(contents.toString('utf-8'))
                        this.emitServiceMessage(
                            colors.bgYellow.yellow.black(' ! ') +
                            ` Expected a private key, but ${pk} appears to be a public key. Skipping it for private key authentication.`,
                        )
                        continue
                    } catch {
                        // Not a valid public key; treat the file contents as a private key below.
                    }

                    this.addPublicKeyAuthMethod(pk, contents)
                }
            } else {
                for (const importer of this.privateKeyImporters) {
                    for (const [name, contents] of await importer.getKeys()) {
                        this.addPublicKeyAuthMethod(name, contents)
                    }
                }
            }
        }

        if (!this.profile.options.auth || this.profile.options.auth === 'agent') {
            const spec = await this.getAgentConnectionSpec()
            if (!spec) {
                // getAgentConnectionSpec() already emitted a detailed reason.
            } else {
                // If user configured specific private keys, try to load their corresponding
                // .pub files and use them first for agent-identity authentication
                if (this.profile.options.privateKeys.length) {
                    for (let pk of this.profile.options.privateKeys) {
                        pk = pk.replace('%h', this.profile.options.host)
                        pk = pk.replace('%r', this.profile.options.user)

                        // Try to load as public key file
                        let pubKeyPath = pk
                        if (!pk.endsWith('.pub')) {
                            pubKeyPath = pk + '.pub'
                        }

                        try {
                            const pubKeyContent = await this.fileProviders.retrieveFile(pubKeyPath)
                            const publicKey = russh.parsePublicKey(pubKeyContent.toString('utf-8'))
                            this.allAuthMethods.push({
                                type: 'agent',
                                ...spec,
                                publicKey,
                            } as AuthMethod)
                            this.emitServiceMessage(`Loaded public key for agent auth: ${pubKeyPath}`)
                        } catch (error) {
                            // Not a public key file or doesn't exist, skip
                            this.emitServiceMessage(
                                `Could not load public key for agent auth from ${pubKeyPath}: ${error}. ` +
                                `Agent-identity authentication will not be attempted for this key.`,
                            )
                        }
                    }
                }

                // Always add fallback agent auth that tries all keys
                this.allAuthMethods.push({
                    type: 'agent',
                    ...spec,
                })
            }
        }
        if (!this.profile.options.auth || this.profile.options.auth === 'password') {
            if (this.profile.options.password) {
                this.allAuthMethods.push({ type: 'saved-password', password: this.profile.options.password })
            }
        }
        if (!this.profile.options.auth || this.profile.options.auth === 'keyboardInteractive') {
            if (this.profile.options.password) {
                this.allAuthMethods.push({ type: 'keyboard-interactive', savedPassword: this.profile.options.password })
            }
            this.allAuthMethods.push({ type: 'keyboard-interactive' })
        }
        if (!this.profile.options.auth || this.profile.options.auth === 'password') {
            this.allAuthMethods.push({ type: 'prompt-password' })
        }
        this.allAuthMethods.push({ type: 'hostbased' })
    }

    private async populateStoredPasswordsForResolvedUsername (): Promise<void> {
        if (!this.authUsername) {
            return
        }

        const storedPassword = await this.passwordStorage.loadPassword(this.profile, this.authUsername)
        if (!storedPassword) {
            return
        }

        if (!this.profile.options.auth || this.profile.options.auth === 'password') {
            const hasSavedPassword = this.allAuthMethods.some(method => method.type === 'saved-password' && method.password === storedPassword)
            if (!hasSavedPassword) {
                const promptIndex = this.allAuthMethods.findIndex(method => method.type === 'prompt-password')
                const insertIndex = promptIndex >= 0 ? promptIndex : this.allAuthMethods.length
                this.allAuthMethods.splice(insertIndex, 0, { type: 'saved-password', password: storedPassword })
            }
        }

        if (!this.profile.options.auth || this.profile.options.auth === 'keyboardInteractive') {
            const existingSaved = this.allAuthMethods.find(method => method.type === 'keyboard-interactive' && method.savedPassword === storedPassword)
            if (!existingSaved) {
                const updatable = this.allAuthMethods.find(method => method.type === 'keyboard-interactive' && method.savedPassword === undefined)
                if (updatable && updatable.type === 'keyboard-interactive') {
                    updatable.savedPassword = storedPassword
                } else {
                    this.allAuthMethods.push({ type: 'keyboard-interactive', savedPassword: storedPassword })
                }
            }
        }
    }

    private async getAgentConnectionSpec (): Promise<russh.AgentConnectionSpec|null> {
        if (this.hostApp.platform === Platform.Windows) {
            if (this.config.store.ssh.agentType === 'auto') {
                let pipeExists = false
                try {
                    await fs.stat(WINDOWS_OPENSSH_AGENT_PIPE)
                    pipeExists = true
                } catch (e) {
                    if (e.code === 'EBUSY') {
                        pipeExists = true
                    }
                }

                if (pipeExists) {
                    return {
                        kind: 'named-pipe',
                        path: WINDOWS_OPENSSH_AGENT_PIPE,
                    }
                } else if (russh.isPageantRunning()) {
                    return {
                        kind: 'pageant',
                    }
                } else {
                    this.emitServiceMessage(colors.bgYellow.yellow.black(' ! ') + ` Agent auth selected, but no running Agent process is found`)
                }
            } else if (this.config.store.ssh.agentType === 'pageant') {
                return {
                    kind: 'pageant',
                }
            } else {
                return {
                    kind: 'named-pipe',
                    path: this.config.store.ssh.agentPath || WINDOWS_OPENSSH_AGENT_PIPE,
                }
            }
        } else {
            const configuredPath = (this.config.store.ssh.agentPath ?? '').trim()
            const envPath = (process.env.SSH_AUTH_SOCK ?? '').trim()
            const agentSocketPath = configuredPath || envPath

            if (!agentSocketPath) {
                this.emitServiceMessage(colors.bgYellow.yellow.black(' ! ') + ' Agent auth selected, but SSH_AUTH_SOCK is not set')
                return null
            }

            // Skip filesystem checks for abstract namespace sockets.
            if (!agentSocketPath.startsWith('@')) {
                try {
                    const stat = await fs.stat(agentSocketPath)
                    if (!stat.isSocket()) {
                        this.emitServiceMessage(colors.bgYellow.yellow.black(' ! ') + ` Agent socket path is not a Unix socket: ${agentSocketPath}`)
                        return null
                    }
                } catch (e) {
                    // eslint-disable-next-line @typescript-eslint/no-base-to-string
                    this.emitServiceMessage(colors.bgYellow.yellow.black(' ! ') + ` Could not access agent socket ${agentSocketPath}: ${e}`)
                    return null
                }
            }

            return {
                kind: 'unix-socket',
                path: agentSocketPath,
            }
        }
        return null
    }

    async openSFTP (): Promise<SFTPSession> {
        if (!(this.ssh instanceof russh.AuthenticatedSSHClient)) {
            throw new Error('Cannot open SFTP session before auth')
        }
        if (this.fileSession) { return this.fileSession }
        const client = this.ssh
        const opening = this.sftpOpening ??= client.openSessionChannel().then(ch => client.activateSFTP(ch))
        try {
            const active = await opening
            if (client !== this.ssh || this.destroying) { throw new Error('SSH connection changed') }
            if (!this.fileSession) {
                this.sftp = active
                this.fileSession = new SFTPSession(active, this.injector)
                this.fileSession.closed$.subscribe(() => {
                    if (this.sftp === active) { this.fileSession = undefined; this.sftp = undefined }
                })
            }
            return this.fileSession
        } finally { if (this.sftpOpening === opening) { this.sftpOpening = undefined } }
    }

    async queryCurrentWorkingDirectory (socketPath = '', executable = '', shell?: russh.Channel): Promise<string|null> {
        if (!(this.ssh instanceof russh.AuthenticatedSSHClient)) { return null }
        if ((socketPath && (!socketPath.startsWith('/') || socketPath.includes('\0'))) ||
            (executable && (!executable.startsWith('/') || executable.includes('\0')))) {
            throw new Error('tmux executable and socket paths must be absolute')
        }
        const key = shell ? await this.shellIdentities.get(shell) : null
        if (shell && !key && this.shellsStarted > 1) {
            throw Object.assign(new Error('Could not bind this tab to a login terminal on the shared SSH connection'), { allowReport: true })
        }
        const parsed = await this.runDirectoryProbe('path', key ?? '', executable, socketPath)
        return typeof parsed.path === 'string' && parsed.path.startsWith('/') && !parsed.path.includes('\0') ? parsed.path : null
    }

    async fitTmuxWindow (shell: russh.Channel, socketPath = '', executable = '', refresh = false): Promise<void> {
        const key = await this.shellIdentities.get(shell)
        if (!key || this.destroying) { return }
        for (const value of [socketPath, executable]) {
            if (value && (!value.startsWith('/') || value.includes('\0'))) { return }
        }
        await this.runDirectoryProbe(refresh ? 'refresh' : 'fit', key, executable, socketPath)
    }

    async bindWatch (shell: russh.Channel, socket: string, executable: string, go = ''): Promise<string> {
        const key = await this.shellIdentities.get(shell)
        if (!key || [socket, executable].some(s => s && (!s.startsWith('/') || s.includes('\0')))) { throw new Error('不能绑定当前 SSH 客户端') }
        const res = await this.runDirectoryProbe(go ? 'watch-return' : 'watch-bind', key, executable, socket, go)
        if (!res.watch || !/^\d+:\$\d+:@\d+:%\d+:\d+$/.test(res.watch)) { throw new Error('当前终端未绑定 tmux 窗格') }
        return res.watch
    }

    async markdownContext (shell: russh.Channel, socket: string, executable: string, capture: boolean): Promise<{ path?: string, recent?: string }> {
        const key = await this.shellIdentities.get(shell)
        if (this.shellsStarted > 1 && !key) { throw new Error('不能确认当前 SSH 标签的终端') }
        if ([socket, executable].some(s => s && (!s.startsWith('/') || s.includes('\0')))) { throw new Error('tmux 路径必须为绝对路径') }
        return this.runDirectoryProbe(capture ? 'markdown' : 'path', key ?? '', executable, socket)
    }

    // Coalesce only concurrent metadata reads for the same login PTY and socket.
    // Guards, captures, clipboard reads and mutations always make a fresh request.
    private panelReads = new WeakMap<russh.Channel, Map<string, Promise<WorkSnapshot>>>()
    async panelSnapshot (shell: russh.Channel, socket: string, executable: string, action: 'list'|'status'): Promise<WorkSnapshot> {
        const key = JSON.stringify([socket, executable, action])
        const reads = this.panelReads.get(shell) ?? new Map<string, Promise<WorkSnapshot>>()
        this.panelReads.set(shell, reads)
        const pending = reads.get(key) ?? reads.get(JSON.stringify([socket, executable, 'list']))
        if (pending) { return pending }
        const read = this.workbench(shell, socket, executable, action)
        reads.set(key, read)
        try { return await read } finally { reads.delete(key) }
    }

    async workbench (shell: russh.Channel, socket: string, executable: string, action: WorkAction, id = '', name = ''): Promise<WorkSnapshot> {
        const key = await this.shellIdentities.get(shell)
        if (!key || this.destroying || [socket, executable].some(s => s && (!s.startsWith('/') || s.includes('\0')))) {
            throw new Error('不能确认当前 SSH 标签或 tmux 路径')
        }
        const info = await this.runDirectoryProbe('workbench', key, executable, socket, JSON.stringify([action, id, name]))
        if (!info.focus || typeof info.path !== 'string' || !Array.isArray(info.panes) ||
            info.panes.some(p => !p || !/^\d+:\$\d+:@\d+:%\d+:\d+$/.test(p.id) ||
                [p.session, p.window, p.index, p.title, p.command, p.path].some(s => typeof s !== 'string'))) {
            throw new Error('无法识别远端工作区数据')
        }
        return { focus: info.focus, captured: info.captured, samples: info.samples, clipboard: info.clipboard, guard: info.guard, waiting: info.waiting === true, finished: info.finished === true, panes: info.panes, path: info.path }
    }

    private async runDirectoryProbe (op: 'list'|'path'|'fit'|'refresh'|'watch-bind'|'watch-return'|'markdown'|'workbench', key = '', executable = '', socketPath = '', watch = ''): Promise<Partial<WorkSnapshot> & { recent?: string, watch?: string, sessions?: string[] }> {
        if (!(this.ssh instanceof russh.AuthenticatedSSHClient)) { throw new Error('SSH is not connected') }
        const ssh = this.ssh
        let channel: russh.Channel|undefined
        let finished = false
        const chunks: Buffer[] = []
        const errors: Buffer[] = []
        const bufferRead = op === 'workbench' && ['buffer-read', 'capture'].includes(JSON.parse(watch)[0])
        const limit = bufferRead ? 12 * 1024 * 1024 : op === 'workbench' ? 1024 * 1024 : 65536
        let size = 0
        let timer: ReturnType<typeof setTimeout>|undefined = undefined
        const subscriptions: { unsubscribe: () => void }[] = []
        const read = async () => {
            const ch = await ssh.activateChannel(await ssh.openSessionChannel())
            if (finished) {
                void ch.close().catch(() => null)
                throw new Error('Working directory probe expired')
            }
            channel = ch
            const output = new Promise<string>((resolve, reject) => {
                const collect = (destination: Buffer[], data: Uint8Array) => {
                    size += data.length
                    if (size > limit) { reject(new Error('Working directory probe output too large')) } else { destination.push(Buffer.from(data)) }
                }
                subscriptions.push(ch.data$.subscribe(data => collect(chunks, data)))
                subscriptions.push(ch.extendedData$.subscribe(([, data]) => collect(errors, data)))
                subscriptions.push(ch.eof$.subscribe(() => resolve(Buffer.concat(chunks).toString('utf8'))))
                subscriptions.push(ch.closed$.subscribe(() => resolve(Buffer.concat(chunks).toString('utf8'))))
            })
            // shell-quote 1.x drops empty argv entries. Encode the argument tuple
            // too: the default socket and executable are both intentionally empty.
            const script = op === 'workbench' ? WORKING_DIRECTORY_PROBE.replace('# WORKBENCH_OPERATION', () => WORKBENCH_PROBE) : WORKING_DIRECTORY_PROBE
            const encoded = Buffer.from(script).toString('base64')
            const args = Buffer.from(JSON.stringify([op, key, executable, socketPath, watch])).toString('base64')
            const code = `import base64,json,sys;sys.argv[1:]=json.loads(base64.b64decode('${args}').decode());exec(base64.b64decode('${encoded}'))`
            const command = shellQuote.quote(['python3', '-c', code])
            const result = (await Promise.all([ch.requestExec(command), output]))[1]
            const frame = result.split(/\r?\n/).filter(line => line.startsWith('TABBY_CWD:')).pop()
            if (!frame) {
                const detail = Buffer.concat(errors).toString('utf8').trim().slice(0, 256)
                throw Object.assign(new Error(detail || 'No directory probe response; check Python 3 and SSH exec access'), { allowReport: true })
            }
            const parsed = JSON.parse(frame.slice('TABBY_CWD:'.length))
            if (typeof parsed.error === 'string') {
                throw Object.assign(new Error(parsed.error), { allowReport: parsed.allowReport === true })
            }
            return parsed
        }
        try {
            return await Promise.race([read(), new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(bufferRead ? 'tmux 复制超时，请分段复制' : 'Working directory detection timed out')), bufferRead ? 45000 : 7000)
            })])
        } catch (error) {
            // A transport/exec failure need not hide a valid report from this tab.
            if (error instanceof Error && !('allowReport' in error)) { Object.assign(error, { allowReport: true }) }
            throw error
        } finally {
            finished = true
            clearTimeout(timer)
            subscriptions.forEach(subscription => subscription.unsubscribe())
            void channel?.close().catch(() => null)
        }
    }

    /** Run a non-interactive tmux query without writing to the user's shell. */
    async queryTmux (pane?: string, socketPath = '', executable = '', watch = ''): Promise<string> {
        if (!(this.ssh instanceof russh.AuthenticatedSSHClient)) {
            throw new Error('Cannot query tmux before auth')
        }
        if (pane && !/^%[0-9]+$/.test(pane)) {
            throw new Error('Invalid tmux pane ID')
        }
        if (socketPath && (!socketPath.startsWith('/') || socketPath.includes('\0'))) {
            throw new Error('tmux socket path must be an absolute path')
        }
        if (executable && (!executable.startsWith('/') || executable.includes('\0'))) {
            throw new Error('tmux executable path must be an absolute path')
        }
        const channel = await this.ssh.activateChannel(await this.ssh.openSessionChannel())
        const chunks: Buffer[] = []
        const errors: Buffer[] = []
        let size = 0
        let timer: ReturnType<typeof setTimeout>|undefined = undefined
        const subscriptions: { unsubscribe: () => void }[] = []
        try {
            const output = new Promise<string>((resolve, reject) => {
                timer = setTimeout(() => reject(new Error('tmux query timed out')), 5000)
                subscriptions.push(channel.data$.subscribe(data => {
                    size += data.length
                    if (size > 1024 * 1024) {
                        reject(new Error('tmux query output too large'))
                    } else {
                        chunks.push(Buffer.from(data))
                    }
                }))
                subscriptions.push(channel.extendedData$.subscribe(([, data]) => {
                    size += data.length
                    if (size > 1024 * 1024) {
                        reject(new Error('tmux query output too large'))
                    } else {
                        errors.push(Buffer.from(data))
                    }
                }))
                subscriptions.push(channel.eof$.subscribe(() => resolve(Buffer.concat(chunks).toString('utf8'))))
                subscriptions.push(channel.closed$.subscribe(() => resolve(Buffer.concat(chunks).toString('utf8'))))
            })
            const command = [executable || 'tmux', ...(socketPath ? ['-S', socketPath] : [])]
            if (watch && !/^\d+:\$\d+:@\d+:%\d+:\d+$/.test(watch)) { throw new Error('Invalid watch target') }
            const [, session, win, id] = watch.split(':')
            command.push(...(watch ? ['display-message', '-p', '-t', session + ':' + win + '.' + id,
                '#{pid}:#{session_id}:#{window_id}:#{pane_id}:#{pane_pid}|#{window_activity}|#{window_bell_flag}|#{pane_dead}|#{pane_dead_status}|#{pane_current_command}'] : pane
                ? ['display-message', '-p', '-t', pane, '#{pane_current_path}']
                : ['list-panes', '-a', '-F', '#{pane_id} #{session_name}:#{window_index}.#{pane_index}']))
            const result = (await Promise.all([channel.requestExec(shellQuote.quote(command)), output]))[1]
            if (!result && errors.length) {
                throw new Error(Buffer.concat(errors).toString('utf8').trim())
            }
            return result
        } finally {
            clearTimeout(timer)
            subscriptions.forEach(subscription => subscription.unsubscribe())
            await channel.close().catch(() => null)
        }
    }

    async start (): Promise<void> {
        await this.init()

        const algorithms = {}
        for (const key of Object.values(SSHAlgorithmType)) {
            algorithms[key] = this.profile.options.algorithms[key].filter(x => supportedAlgorithms[key].includes(x))
        }

        // eslint-disable-next-line @typescript-eslint/init-declarations
        let transport: russh.SshTransport
        if (this.profile.options.proxyCommand) {
            this.emitServiceMessage(colors.bgBlue.black(' Proxy command ') + ` Using ${this.profile.options.proxyCommand}`)

            const argv = shellQuote.parse(this.profile.options.proxyCommand)
            transport = await russh.SshTransport.newCommand(argv[0], argv.slice(1))
        } else if (this.jumpChannel) {
            transport = await russh.SshTransport.newSshChannel(this.jumpChannel.take())
            this.jumpChannel = null
        } else if (this.profile.options.socksProxyHost) {
            this.emitServiceMessage(colors.bgBlue.black(' Proxy ') + ` Using ${this.profile.options.socksProxyHost}:${this.profile.options.socksProxyPort}`)
            transport = await russh.SshTransport.newSocksProxy(
                this.profile.options.socksProxyHost,
                this.profile.options.socksProxyPort ?? 1080,
                this.profile.options.host,
                this.profile.options.port ?? 22,
            )
        } else if (this.profile.options.httpProxyHost) {
            this.emitServiceMessage(colors.bgBlue.black(' Proxy ') + ` Using ${this.profile.options.httpProxyHost}:${this.profile.options.httpProxyPort}`)
            transport = await russh.SshTransport.newHttpProxy(
                this.profile.options.httpProxyHost,
                this.profile.options.httpProxyPort ?? 8080,
                this.profile.options.host,
                this.profile.options.port ?? 22,
            )
        } else {
            transport = await russh.SshTransport.newSocket(`${this.profile.options.host.trim()}:${this.profile.options.port ?? 22}`)
        }

        this.ssh = await russh.SSHClient.connect(
            transport,
            async key => {
                if (!await this.verifyHostKey(key)) {
                    return false
                }
                this.logger.info('Host key verified')
                return true
            },
            {
                preferred: {
                    ciphers: this.profile.options.algorithms[SSHAlgorithmType.CIPHER].filter(x => supportedAlgorithms[SSHAlgorithmType.CIPHER].includes(x)),
                    kex: this.profile.options.algorithms[SSHAlgorithmType.KEX].filter(x => supportedAlgorithms[SSHAlgorithmType.KEX].includes(x)),
                    mac: this.profile.options.algorithms[SSHAlgorithmType.HMAC].filter(x => supportedAlgorithms[SSHAlgorithmType.HMAC].includes(x)),
                    key: this.profile.options.algorithms[SSHAlgorithmType.HOSTKEY].filter(x => supportedAlgorithms[SSHAlgorithmType.HOSTKEY].includes(x)),
                    compression: this.profile.options.algorithms[SSHAlgorithmType.COMPRESSION].filter(x => supportedAlgorithms[SSHAlgorithmType.COMPRESSION].includes(x)),
                },
                keepaliveIntervalSeconds: this.profile.options.keepaliveInterval ? Math.round(this.profile.options.keepaliveInterval / 1000) : undefined,
                keepaliveCountMax: this.profile.options.keepaliveCountMax,
                connectionTimeoutSeconds: this.profile.options.readyTimeout ? Math.round(this.profile.options.readyTimeout / 1000) : undefined,
            },
        )

        this.ssh.banner$.subscribe(banner => {
            if (!this.profile.options.skipBanner) {
                this.emitServiceMessage(banner)
            }
        })

        this.previouslyDisconnected = false
        this.ssh.disconnect$.subscribe(() => {
            if (!this.previouslyDisconnected) {
                this.previouslyDisconnected = true
                // Let service messages drain
                setTimeout(() => {
                    this.destroy()
                })
            }
        })

        // Authentication

        this.authUsername ??= this.profile.options.user
        if (!this.authUsername) {
            const modal = this.ngbModal.open(PromptModalComponent)
            modal.componentInstance.prompt = `Username for ${this.profile.options.host}`
            try {
                const result = await modal.result.catch(() => null)
                this.authUsername = result?.value ?? null
            } catch {
                this.authUsername = 'root'
            }
        }

        if (this.authUsername?.startsWith('$')) {
            try {
                const result = process.env[this.authUsername.slice(1)]
                this.authUsername = result ?? this.authUsername
            } catch {
                this.authUsername = 'root'
            }
        }

        await this.populateStoredPasswordsForResolvedUsername()

        const authenticatedClient = await this.handleAuth()
        if (authenticatedClient) {
            this.ssh = authenticatedClient
        } else {
            this.ssh.disconnect()
            this.passwordStorage.deletePassword(this.profile, this.authUsername ?? undefined)
            // eslint-disable-next-line @typescript-eslint/no-base-to-string
            throw new Error('Authentication rejected')
        }

        // auth success

        if (this.savedPassword) {
            this.passwordStorage.savePassword(this.profile, this.savedPassword, this.authUsername ?? undefined)
        }

        for (const fw of this.profile.options.forwardedPorts) {
            this.addPortForward(Object.assign(new ForwardedPort(), fw))
        }

        this.open = true

        this.ssh.tcpChannelOpen$.subscribe(async event => {
            this.logger.info(`Incoming forwarded connection: ${event.clientAddress}:${event.clientPort} -> ${event.targetAddress}:${event.targetPort}`)

            if (!(this.ssh instanceof russh.AuthenticatedSSHClient)) {
                throw new Error('Cannot open agent channel before auth')
            }

            const channel = await this.ssh.activateChannel(event.channel)

            const forward = this.forwardedPorts.find(x => x.port === event.targetPort && x.host === event.targetAddress)
            if (!forward) {
                this.emitServiceMessage(colors.bgRed.black(' X ') + ` Rejected incoming forwarded connection for unrecognized port ${event.targetAddress}:${event.targetPort}`)
                channel.close()
                return
            }

            const socket = new Socket()
            socket.connect(forward.targetPort, forward.targetAddress)
            socket.on('error', e => {
                // eslint-disable-next-line @typescript-eslint/no-base-to-string
                this.emitServiceMessage(colors.bgRed.black(' X ') + ` Could not forward the remote connection to ${forward.targetAddress}:${forward.targetPort}: ${e}`)
                channel.close()
            })

            this.setupSocketChannelEvents(channel, socket, 'Remote forward')

            socket.on('connect', () => {
                this.logger.info('Connection forwarded')
            })
        })

        this.ssh.x11ChannelOpen$.subscribe(async event => {
            this.logger.info(`Incoming X11 connection from ${event.clientAddress}:${event.clientPort}`)
            const displaySpec = (this.config.store.ssh.x11Display || process.env.DISPLAY) ?? 'localhost:0'
            this.logger.debug(`Trying display ${displaySpec}`)

            if (!(this.ssh instanceof russh.AuthenticatedSSHClient)) {
                throw new Error('Cannot open agent channel before auth')
            }

            const channel = await this.ssh.activateChannel(event.channel)

            const socket = new X11Socket()
            try {
                const x11Stream = await socket.connect(displaySpec)
                this.logger.info('Connection forwarded')
                this.setupSocketChannelEvents(channel, x11Stream, 'X11 forward')
            } catch (e) {
                // eslint-disable-next-line @typescript-eslint/no-base-to-string
                this.emitServiceMessage(colors.bgRed.black(' X ') + ` Could not connect to the X server: ${e}`)
                this.emitServiceMessage(`    Tabby tried to connect to ${JSON.stringify(X11Socket.resolveDisplaySpec(displaySpec))} based on the DISPLAY environment var (${displaySpec})`)
                if (process.platform === 'win32') {
                    this.emitServiceMessage('    To use X forwarding, you need a local X server, e.g.:')
                    this.emitServiceMessage('    * VcXsrv: https://sourceforge.net/projects/vcxsrv/')
                    this.emitServiceMessage('    * Xming: https://sourceforge.net/projects/xming/')
                }
                channel.close()
            }
        })

        this.ssh.agentChannelOpen$.subscribe(async newChannel => {
            if (!(this.ssh instanceof russh.AuthenticatedSSHClient)) {
                throw new Error('Cannot open agent channel before auth')
            }

            const channel = await this.ssh.activateChannel(newChannel)

            const spec = await this.getAgentConnectionSpec()
            if (!spec) {
                await channel.close()
                return
            }

            const agent = await russh.SSHAgentStream.connect(spec)
            channel.data$.subscribe(data => agent.write(data))
            agent.data$.subscribe(data => channel.write(data), undefined, () => channel.close())
            channel.closed$.subscribe(() => agent.close())
        })
    }

    private async verifyHostKey (key: russh.SshPublicKey): Promise<boolean> {
        this.serverFingerprint = key.fingerprint()
        this.emitServiceMessage('Host key fingerprint:')
        this.emitServiceMessage(colors.white.bgBlack(` ${key.algorithm()} `) + colors.bgBlackBright(' ' + key.fingerprint() + ' '))
        if (!this.config.store.ssh.verifyHostKeys) {
            return true
        }
        const selector = {
            host: this.profile.options.host,
            port: this.profile.options.port ?? 22,
            type: key.algorithm(),
        }

        const keyDigest = crypto.createHash('sha256').update(key.bytes()).digest('base64')

        const knownHost = this.profile.options.host ? this.knownHosts.getFor(selector) : null
        if (!knownHost || knownHost.digest !== keyDigest) {
            const modal = this.ngbModal.open(HostKeyPromptModalComponent)
            modal.componentInstance.selector = selector
            modal.componentInstance.digest = keyDigest
            return modal.result.catch(() => false)
        }
        return true
    }

    emitServiceMessage (msg: string): void {
        this.serviceMessage.next(msg)
        this.logger.info(stripAnsi(msg))
    }

    emitKeyboardInteractivePrompt (prompt: KeyboardInteractivePrompt): void {
        this.logger.info('Keyboard-interactive auth:', prompt.name, prompt.instruction)
        this.emitServiceMessage(colors.bgBlackBright(' ') + ` Keyboard-interactive auth requested: ${prompt.name}`)
        if (prompt.instruction) {
            for (const line of prompt.instruction.split('\n')) {
                this.emitServiceMessage(line)
            }
        }
        this.keyboardInteractivePrompt.next(prompt)
    }

    async handleAuth (): Promise<russh.AuthenticatedSSHClient|null> {
        const subscription = this.ssh.disconnect$.subscribe(() => {
            // Auto auth and >=3 keys found
            if (!this.profile.options.auth && this.allAuthMethods.filter(x => x.type === 'publickey').length >= 3) {
                this.emitServiceMessage('The server has disconnected during authentication.')
                this.emitServiceMessage('This may happen if too many private key authentication attemps are made.')
                this.emitServiceMessage('You can set the specific private key for authentication in the profile settings.')
            }
        })
        try {
            return await this._handleAuth()
        } finally {
            subscription.unsubscribe()
        }
    }

    // eslint-disable-next-line max-statements
    private async _handleAuth (): Promise<russh.AuthenticatedSSHClient|null> {
        this.activePrivateKey = null

        if (!(this.ssh instanceof russh.SSHClient)) {
            throw new Error('Wrong state for auth handling')
        }

        if (!this.authUsername) {
            throw new Error('No username')
        }

        const noneResult = await this.ssh.authenticateNone(this.authUsername)
        if (noneResult instanceof russh.AuthenticatedSSHClient) {
            return noneResult
        }

        let remainingMethods = [...this.allAuthMethods]
        let methodsLeft = noneResult.remainingMethods

        function maybeSetRemainingMethods (r: russh.AuthFailure) {
            if (r.remainingMethods.length) {
                methodsLeft = r.remainingMethods
            }
        }

        while (true) {
            const m = methodsLeft
            const method = remainingMethods.find(x => m.length === 0 || m.includes(sshAuthTypeForMethod(x)))

            if (this.previouslyDisconnected || !method) {
                return null
            }

            remainingMethods = remainingMethods.filter(x => x !== method)

            if (method.type === 'saved-password') {
                this.emitServiceMessage(this.translate.instant('Using saved password'))
                const result = await this.ssh.authenticateWithPassword(this.authUsername, method.password)
                if (result instanceof russh.AuthenticatedSSHClient) {
                    return result
                }
                maybeSetRemainingMethods(result)
            }
            if (method.type === 'prompt-password') {
                const modal = this.ngbModal.open(PromptModalComponent)
                modal.componentInstance.prompt = `Password for ${this.authUsername}@${this.profile.options.host}`
                modal.componentInstance.password = true
                modal.componentInstance.showRememberCheckbox = true
                const prefilledPassword = await this.passwordStorage.loadPassword(this.profile, this.authUsername)
                if (prefilledPassword) {
                    modal.componentInstance.value = prefilledPassword
                }

                try {
                    const promptResult = await modal.result.catch(() => null)
                    if (promptResult) {
                        if (promptResult.remember) {
                            this.savedPassword = promptResult.value
                        }
                        const result = await this.ssh.authenticateWithPassword(this.authUsername, promptResult.value)
                        if (result instanceof russh.AuthenticatedSSHClient) {
                            return result
                        }
                        maybeSetRemainingMethods(result)
                    } else {
                        continue
                    }
                } catch {
                    continue
                }
            }
            if (method.type === 'publickey') {
                try {
                    const key = await this.loadPrivateKey(method.name, method.contents)
                    this.emitServiceMessage(`Trying private key: ${method.name}`)
                    const result = await this.ssh.authenticateWithKeyPair(this.authUsername, key, null)
                    if (result instanceof russh.AuthenticatedSSHClient) {
                        return result
                    }
                    maybeSetRemainingMethods(result)
                } catch (e) {
                    this.emitServiceMessage(colors.bgYellow.yellow.black(' ! ') + ` Failed to load private key ${method.name}: ${e}`)
                    continue
                }
            }
            if (method.type === 'keyboard-interactive') {
                let state: russh.AuthenticatedSSHClient|russh.KeyboardInteractiveAuthenticationState = await this.ssh.startKeyboardInteractiveAuthentication(this.authUsername)

                while (true) {
                    if (state.state === 'failure') {
                        maybeSetRemainingMethods(state)
                        break
                    }

                    const prompts = state.prompts()

                    let responses: string[] = []
                    // OpenSSH can send a k-i request without prompts
                    // just respond ok to it
                    if (prompts.length > 0) {
                        const prompt = new KeyboardInteractivePrompt(
                            state.name,
                            state.instructions,
                            state.prompts(),
                        )

                        if (method.savedPassword) {
                            // eslint-disable-next-line max-depth
                            for (let i = 0; i < prompt.prompts.length; i++) {
                                // eslint-disable-next-line max-depth
                                if (prompt.isAPasswordPrompt(i)) {
                                    prompt.responses[i] = method.savedPassword
                                }
                            }
                        }

                        this.emitKeyboardInteractivePrompt(prompt)

                        try {
                            // eslint-disable-next-line @typescript-eslint/await-thenable
                            responses = await prompt.promise
                        } catch {
                            break // this loop
                        }
                    }

                    state = await this.ssh.continueKeyboardInteractiveAuthentication(responses)

                    if (state instanceof russh.AuthenticatedSSHClient) {
                        return state
                    }
                }
            }
            if (method.type === 'agent') {
                try {
                    const result = method.publicKey ? await this.ssh.authenticateWithAgentIdentity(this.authUsername, method, method.publicKey) : await this.ssh.authenticateWithAgent(this.authUsername, method)
                    if (result instanceof russh.AuthenticatedSSHClient) {
                        return result
                    }
                    maybeSetRemainingMethods(result)
                } catch (e) {
                    const identitySuffix = method.publicKey ? ` with identity ${method.publicKey.fingerprint()}` : ''
                    this.emitServiceMessage(colors.bgYellow.yellow.black(' ! ') + ` Failed to authenticate using agent${identitySuffix}: ${e}`)
                    continue
                }
            }
        }
        return null
    }

    async addPortForward (fw: ForwardedPort): Promise<void> {
        if (fw.type === PortForwardType.Local || fw.type === PortForwardType.Dynamic) {
            await fw.startLocalListener(async (accept, reject, sourceAddress, sourcePort, targetAddress, targetPort) => {
                this.logger.info(`New connection on ${fw}`)
                if (!(this.ssh instanceof russh.AuthenticatedSSHClient)) {
                    this.logger.error(`Connection while unauthenticated on ${fw}`)
                    reject()
                    return
                }
                const channel = await this.ssh.activateChannel(await this.ssh.openTCPForwardChannel({
                    addressToConnectTo: targetAddress,
                    portToConnectTo: targetPort,
                    originatorAddress: sourceAddress ?? '127.0.0.1',
                    originatorPort: sourcePort ?? 0,
                }).catch(err => {
                    this.emitServiceMessage(colors.bgRed.black(' X ') + ` Remote has rejected the forwarded connection to ${targetAddress}:${targetPort} via ${fw}: ${err}`)
                    reject()
                    throw err
                }))
                const socket = accept()

                this.setupSocketChannelEvents(channel, socket, 'Local forward')
            }).then(() => {
                this.emitServiceMessage(colors.bgGreen.black(' -> ') + ` Forwarded ${fw}`)
                this.forwardedPorts.push(fw)
            }).catch(e => {
                this.emitServiceMessage(colors.bgRed.black(' X ') + ` Failed to forward port ${fw}: ${e}`)
                throw e
            })
        }
        if (fw.type === PortForwardType.Remote) {
            if (!(this.ssh instanceof russh.AuthenticatedSSHClient)) {
                throw new Error('Cannot add remote port forward before auth')
            }
            try {
                await this.ssh.forwardTCPPort(fw.host, fw.port)
            } catch (err) {
                // eslint-disable-next-line @typescript-eslint/no-base-to-string
                this.emitServiceMessage(colors.bgRed.black(' X ') + ` Remote rejected port forwarding for ${fw}: ${err}`)
                return
            }
            this.emitServiceMessage(colors.bgGreen.black(' <- ') + ` Forwarded ${fw}`)
            this.forwardedPorts.push(fw)
        }
    }

    async removePortForward (fw: ForwardedPort): Promise<void> {
        if (fw.type === PortForwardType.Local || fw.type === PortForwardType.Dynamic) {
            fw.stopLocalListener()
            this.forwardedPorts = this.forwardedPorts.filter(x => x !== fw)
        }
        if (fw.type === PortForwardType.Remote) {
            if (!(this.ssh instanceof russh.AuthenticatedSSHClient)) {
                throw new Error('Cannot remove remote port forward before auth')
            }
            this.ssh.stopForwardingTCPPort(fw.host, fw.port)
            this.forwardedPorts = this.forwardedPorts.filter(x => x !== fw)
        }
        this.emitServiceMessage(`Stopped forwarding ${fw}`)
    }

    async destroy (): Promise<void> {
        if (this.destroying) { return }
        this.destroying = true
        this.open = false
        this.logger.info('Destroying')
        this.willDestroy.next()
        this.willDestroy.complete()
        this.serviceMessage.complete()
        this.ssh.disconnect()
    }

    async openShellChannel (options: { x11: boolean, size?: { columns: number, rows: number } }): Promise<russh.Channel> {
        // Only channel creation is serialized, never interactive I/O. Capture the
        // new login session before a second tab on this transport can create a PTY.
        const previous = this.shellStartQueue
        let release!: () => void
        this.shellStartQueue = new Promise<void>(resolve => { release = resolve })
        await previous
        try {
            const before = this.shellsStarted ? await this.listLoginTerminals() : []
            const ch = await this.startShellChannel(options)
            this.shellsStarted++
            const binding = this.bindLoginTerminal(before)
            this.shellIdentities.set(ch, binding)
            void binding.then(release, release)
            return ch
        } catch (error) {
            release()
            throw error
        }
    }

    private async listLoginTerminals (): Promise<string[]|null> {
        try {
            const { sessions } = await this.runDirectoryProbe('list')
            if (Array.isArray(sessions) && sessions.every(value => typeof value === 'string')) { return sessions }
        } catch (error) {
            this.logger.debug('SSH terminal binding unavailable', error.message)
        }
        return null
    }

    private async bindLoginTerminal (before: string[]|null): Promise<string|null> {
        if (!before) { return null }
        for (let attempt = 0; attempt < 3; attempt++) {
            const after = await this.listLoginTerminals()
            if (!after) { break }
            const added = after.filter(key => !before.includes(key))
            if (added.length) { return added.length === 1 ? added[0] : null }
            if (attempt < 2) { await new Promise(resolve => setTimeout(resolve, 100)) }
        }
        return null
    }

    private async startShellChannel (options: { x11: boolean, size?: { columns: number, rows: number } }): Promise<russh.Channel> {
        if (!(this.ssh instanceof russh.AuthenticatedSSHClient)) {
            throw new Error('Cannot open shell channel before auth')
        }
        const ch = await this.ssh.activateChannel(await this.ssh.openSessionChannel())
        try {
            await ch.requestPTY('xterm-256color', {
                columns: options.size?.columns || 80,
                rows: options.size?.rows || 24,
                pixHeight: 0,
                pixWidth: 0,
            })
            if (options.x11) {
                await ch.requestX11Forwarding({
                    singleConnection: false,
                    authProtocol: 'MIT-MAGIC-COOKIE-1',
                    authCookie: crypto.randomBytes(16).toString('hex'),
                    screenNumber: 0,
                })
            }
            if (this.profile.options.agentForward) {
                await ch.requestAgentForwarding()
            }
            await ch.requestShell()
            return ch
        } catch (error) {
            await ch.close().catch(() => null)
            throw error
        }
    }

    private setupSocketChannelEvents (channel: russh.Channel, socket: Socket, logPrefix: string): void {
        // Channel → Socket data flow with error handling
        channel.data$.subscribe({
            next: data => socket.write(data),
            error: err => {
                this.logger.error(`${logPrefix}: channel data error: ${err}`)
                socket.destroy()
            },
        })

        // Socket → Channel data flow with proper conversion
        socket.on('data', data => {
            try {
                channel.write(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
            } catch (err) {
                this.logger.error(`${logPrefix}: channel write error: ${err}`)
                socket.destroy(new Error(`${logPrefix}failed to write to channel: ${err}`))
            }
        })

        // Handle EOF from remote
        channel.eof$.subscribe(() => {
            this.logger.debug(`${logPrefix}: channel EOF received, ending socket`)
            socket.end()
        })

        // Handle channel close
        channel.closed$.subscribe(() => {
            this.logger.debug(`${logPrefix}: channel closed, destroying socket`)
            socket.destroy()
        })

        // Handle socket errors
        socket.on('error', err => {
            this.logger.error(`${logPrefix}: socket error: ${err}`)
            channel.close()
        })

        // Handle socket close
        socket.on('close', () => {
            this.logger.debug(`${logPrefix}: socket closed, closing channel`)
            channel.close()
        })

        // Handle EOF from local
        socket.on('end', () => {
            this.logger.debug(`${logPrefix}: socket end, sending EOF to channel`)
            channel.eof()
        })
    }

    async loadPrivateKey (name: string, privateKeyContents: Buffer): Promise<russh.KeyPair> {
        this.activePrivateKey = await this.loadPrivateKeyWithPassphraseMaybe(privateKeyContents.toString())
        return this.activePrivateKey
    }

    async loadPrivateKeyWithPassphraseMaybe (privateKey: string): Promise<russh.KeyPair> {
        const keyHash = crypto.createHash('sha512').update(privateKey).digest('hex')

        privateKey = privateKey.replaceAll('EC PRIVATE KEY', 'PRIVATE KEY')

        let triedSavedPassphrase = false
        let passphrase: string|null = null
        while (true) {
            try {
                return await russh.KeyPair.parse(privateKey, passphrase ?? undefined)
            } catch (e) {
                if (!triedSavedPassphrase) {
                    passphrase = await this.passwordStorage.loadPrivateKeyPassword(keyHash)
                    triedSavedPassphrase = true
                    continue
                }
                if ([
                    'Error: Keys(KeyIsEncrypted)',
                    'Error: Keys(SshKey(Ppk(Encrypted)))',
                    'Error: Keys(SshKey(Ppk(IncorrectMac)))',
                    'Error: Keys(SshKey(Crypto))',
                ].includes(e.toString())) {
                    await this.passwordStorage.deletePrivateKeyPassword(keyHash)

                    const modal = this.ngbModal.open(PromptModalComponent)
                    modal.componentInstance.prompt = 'Private key passphrase'
                    modal.componentInstance.password = true
                    modal.componentInstance.showRememberCheckbox = true

                    const result = await modal.result.catch(() => {
                        throw new Error('Passphrase prompt cancelled')
                    })

                    passphrase = result?.value
                    if (passphrase && result.remember) {
                        this.passwordStorage.savePrivateKeyPassword(keyHash, passphrase)
                    }
                } else {
                    this.notifications.error('Could not read the private key', e.toString())
                    throw e
                }
            }
        }
    }

    ref (): void {
        this.refCount++
    }

    unref (): void {
        this.refCount--
        if (this.refCount === 0) {
            this.destroy()
        }
    }
}
