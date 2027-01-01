import { Component, OnDestroy } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { AppService, FileTransfer, HotkeysService, PlatformService, SplitTabComponent } from 'tabby-core'
import { posix as path } from 'path'
import { SFTPFile, SFTPSession } from '../session/sftp'
import { TabFileTransfer } from '../session/tabTransfer'
import { SSHTabComponent } from './sshTab.component'

export function sshTabs (app: AppService): SSHTabComponent[] {
    return app.tabs.flatMap(t => t instanceof SplitTabComponent ? t.getAllTabs() : [t])
        .filter((t): t is SSHTabComponent => t instanceof SSHTabComponent)
}

function source (tab: SSHTabComponent, i: number) {
    return { tab, session: tab.session, ssh: tab.sshSession,
        label: (i + 1) + ' · ' + tab.profile.name + ' · ' + (tab.sshSession?.authUsername || tab.profile.options.user) +
            '@' + tab.profile.options.host + ':' + (tab.profile.options.port || 22) }
}
type Source = ReturnType<typeof source>
// Keep preferences scoped to live tabs; never carry a path over a reconnect.
const destinations = new WeakMap<SSHTabComponent, { session: Source['session'], peer: WeakRef<SSHTabComponent>, peerSession: WeakRef<object>, path: string }>()
const reserved = new Set<string>()
interface Ticket { hosts: string[], start: () => void }
const waiting: Ticket[] = []
const active = new Set<Ticket>()
let concurrency = 2
let perHost = 2
function dispatch (): void {
    while (active.size < concurrency) {
        const next = waiting.findIndex(t => t.hosts.every(host =>
            [...active].filter(a => a.hosts.includes(host)).length < perHost))
        if (next < 0) { break }
        const [ticket] = waiting.splice(next, 1)
        active.add(ticket)
        ticket.start()
    }
}

export async function enqueue (task: TabFileTransfer, hosts: string[], operation: () => Promise<void>): Promise<void> {
    let running: Ticket|undefined
    const release = () => {
        if (running) { active.delete(running); running = undefined; dispatch() }
    }
    const acquire = async () => {
        if (task.isCancelled()) { return }
        const status = task.getStatus?.() ?? ''
        await new Promise<void>(resolve => {
            const ticket: Ticket = { hosts, start: () => { running = ticket; resolve() } }
            waiting.push(ticket)
            dispatch()
            if (!running) {
                task.onQueueCancel = () => {
                    const i = waiting.indexOf(ticket)
                    if (i < 0) { return }
                    waiting.splice(i, 1)
                    resolve()
                }
                task.setStatus('排队中')
                task.setAction('优先', () => {
                    const i = waiting.indexOf(ticket)
                    if (i > 0) { waiting.splice(i, 1); waiting.unshift(ticket) }
                })
            }
        })
        task.onQueueCancel = undefined
        if (running && !task.isCancelled()) { task.enablePause(); task.setStatus(status) }
    }
    try {
        await acquire()
        if (!running || task.isCancelled()) { return }
        task.yieldSlot = async pause => {
            release()
            await pause
            await acquire()
        }
        await operation()
    } finally {
        task.yieldSlot = undefined
        release()
    }
}

interface Side {
    src?: Source
    sftp?: SFTPSession
    version: number
    path: string
    input: string
    loading: boolean
    files: SFTPFile[]
    visible: SFTPFile[]
    offset: number
    viewport?: HTMLElement
    error: string
}

@Component({
    selector: 'ssh-dual-files',
    templateUrl: './dualFiles.component.pug',
    styles: [`
        .panels { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:1rem; }
        .panel { border:1px solid #8886; padding:.5rem; border-radius:.4rem; }
        .entries { height:48vh; overflow:auto; }
        .entry { height:40px; display:flex; align-items:center; gap:.25rem; border-bottom:1px solid #8883; padding:.25rem; }
        .entry[draggable=true] { cursor:grab; }
        .entry > :first-child { flex:1; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; text-align:left; }
        .drop { outline:2px dashed var(--bs-primary); }
        @media (max-width:600px) { .panels { grid-template-columns:1fr; } .entries { height:20vh; } }
    `],
})
export class DualFilesComponent implements OnDestroy {
    sources: Source[] = []
    sides: Side[] = [0, 1].map(() => ({ version: 0, path: '/', input: '/', loading: false, files: [], visible: [], offset: 0, error: '' }))
    dragging?: { from: Side, file: SFTPFile }
    busy = false
    message = ''
    get limits (): [number, number] { return [concurrency, perHost] }
    setLimits (total: number, host: number): void {
        const limit = (n: number) => Number.isInteger(n) && n > 0 && n <= 8 ? n : 2
        concurrency = limit(total)
        perHost = limit(host)
        dispatch()
    }
    private closed = false
    private readonly reloadPending = new Set<Side>()

    constructor (public modal: NgbActiveModal, private app: AppService, private platform: PlatformService, private keys: HotkeysService) {}

    ngOnInit (): void {
        this.keys.disable()
        this.sources = sshTabs(this.app).filter(t => t.session?.open && t.sshSession?.open).map(source)
        const left = this.sources.find(s => s.tab.hasFocus) ?? this.sources[0]
        if (!left) { return }
        const last = destinations.get(left.tab)
        const peer = last?.session === left.session && last ? this.sources.find(s =>
            s.tab === last.peer.deref() && s.session === last.peerSession.deref()) : undefined
        const right = peer ?? this.sources.find(s => s !== left)
        void this.change(this.sides[0], left)
        if (right) { void this.change(this.sides[1], right, peer ? last?.path : undefined) }
    }

    ngOnDestroy (): void { this.closed = true; this.reloadPending.clear(); this.keys.enable() }

    private flushReload (): void {
        if (this.busy || this.closed) { return }
        for (const side of this.reloadPending) {
            if (side.loading) { continue }
            this.reloadPending.delete(side)
            if (side.input === side.path) { void this.load(side, side.path) }
        }
    }

    private live (s: Source): boolean {
        return !this.closed && sshTabs(this.app).includes(s.tab) && s.tab.session === s.session && !!s.session?.open &&
            s.tab.sshSession === s.ssh && !!s.ssh?.open
    }

    swap (): void {
        if (this.busy || this.sides.some(s => s.loading)) { return }
        this.dragging = undefined
        this.sides.reverse()
    }

    windowFiles (side: Side, viewport?: HTMLElement): void {
        if (viewport) { side.viewport = viewport }
        const count = Math.max(60, Math.ceil((viewport?.clientHeight ?? 0) / 40) + 32)
        const first = Math.max(0, Math.min(Math.floor((viewport?.scrollTop ?? 0) / 40) - 16, side.files.length - count))
        if (viewport && first === side.offset && side.visible.length === Math.min(count, side.files.length)) { return }
        side.offset = first
        side.visible = side.files.slice(first, first + count)
    }

    async change (side: Side, src: Source, saved?: string): Promise<void> {
        if (this.busy) { return }
        this.dragging = undefined
        side.src = src
        side.sftp = undefined
        side.files = []
        this.windowFiles(side)
        side.input = side.path = src.tab.sftpPath || '/'
        const version = ++side.version
        side.loading = true
        let folder = saved
        try { folder ??= await src.tab.resolveCurrentWorkingDirectory?.() ?? undefined } catch { /* use the last SFTP directory */ }
        if (version !== side.version || this.closed) { return }
        await this.load(side, folder || side.path)
    }

    async load (side: Side, directory: string): Promise<void> {
        const s = side.src
        if (!s || this.busy || this.closed) { return }
        const version = ++side.version
        this.dragging = undefined
        side.loading = true
        side.error = ''
        try {
            if (!this.live(s)) { throw new Error('连接已变化，请重新打开双栏') }
            if (!directory.startsWith('/') || directory.includes('\0')) { throw new Error('请输入绝对路径') }
            const folder = path.resolve(directory)
            const client = side.sftp ?? await s.ssh!.openSFTP()
            if (!this.live(s) || version !== side.version) { return }
            const files = await client.readdir(folder)
            if (version !== side.version) { return }
            if (!this.live(s)) { throw new Error('连接已断开') }
            const changed = side.path !== folder
            side.path = side.input = folder
            side.sftp = client
            side.files = files.filter(f => f.name && f.name !== '.' && f.name !== '..' && path.join(folder, f.name) === f.fullPath &&
                !/[\\/\x00-\x1f]/.test(f.name)).sort((a,b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name))
            if (changed && side.viewport) { side.viewport.scrollTop = 0 }
            this.windowFiles(side)
        } catch (e) {
            if (version === side.version) { side.error = e.message; side.input = side.path }
        } finally {
            if (version === side.version) { side.loading = false; this.flushReload() }
        }
    }

    drag (event: DragEvent, from: Side, file: SFTPFile): void {
        if (!event.dataTransfer || this.busy || file.isSymlink) { event.preventDefault(); return }
        event.dataTransfer.setData('application/x-tabby-file', 'internal')
        event.dataTransfer.effectAllowed = 'copy'
        this.dragging = { from, file }
    }

    drop (event: DragEvent, to: Side): void {
        event.preventDefault()
        event.stopPropagation()
        const drag = this.dragging
        this.dragging = undefined
        if (drag && drag.from !== to && event.dataTransfer?.getData('application/x-tabby-file') === 'internal') {
            void this.copy(drag.from, drag.file)
        }
    }

    async copy (from: Side, file: SFTPFile): Promise<void> {
        const to = this.sides.find(s => s !== from)!
        const a = from.src, b = to.src, src = from.sftp, dst = to.sftp
        if (this.busy || from.loading || to.loading || !a || !b || !src || !dst || !from.files.includes(file) || file.isSymlink) { return }
        const target = path.join(to.path, file.name)
        const valid = () => this.live(a) && this.live(b) && from.src === a && to.src === b && from.sftp === src && to.sftp === dst
        let submitted = false
        this.busy = true
        this.message = ''
        try {
            if (!valid()) { throw new Error('连接已变化，请重新打开双栏') }
            if (to.input !== to.path || from.input !== from.path) { throw new Error('路径已编辑，请先按回车进入目录') }
            const same = a.ssh === b.ssh || a.tab.profile.options.host === b.tab.profile.options.host ||
                (!!a.ssh?.serverFingerprint && a.ssh.serverFingerprint === b.ssh?.serverFingerprint)
            if (same && (target === file.fullPath || file.isDirectory && target.startsWith(file.fullPath + '/'))) {
                throw new Error('不能复制到自身或子目录')
            }
            if (to.files.some(f => f.name === file.name)) { throw new Error('目标已存在，不覆盖') }
            const answer = await this.platform.showMessageBox({ type: 'warning', message: '复制到另一栏？',
                detail: a.label + '\n' + file.fullPath + '\n→ ' + b.label + '\n' + target + '\n通过本机中转，不覆盖已有文件。',
                buttons: ['取消', '复制'], cancelId: 0, defaultId: 0 })
            if (answer.response !== 1 || !valid()) { return }
            const bound = (s: Source) => s.tab.session === s.session && !!s.session?.open && s.tab.sshSession === s.ssh && !!s.ssh?.open
            const folder = to.path
            const key = JSON.stringify([b.ssh?.serverFingerprint || b.tab.profile.options.host, b.ssh?.authUsername, target])
            if (reserved.has(key)) { throw new Error('目标正在传输或已排队') }
            if (reserved.size >= 64) { throw new Error('队列已满，最多 64 项') }
            const launch = async () => {
                if (!bound(a) || !bound(b) || reserved.has(key) || reserved.size >= 64) { throw new Error('连接已变化或目标已排队') }
                reserved.add(key)
                const task = new TabFileTransfer(file)
                try {
                    this.platform.registerFileTransfer(task)
                    await FileTransfer.during(task, file.name, () => enqueue(task, [a, b].map(s => s.ssh?.serverFingerprint || s.tab.profile.options.host), async () => {
                        if (!bound(a) || !bound(b)) { throw new Error('传输连接已变化') }
                        const current = (await src.readdir(path.dirname(file.fullPath))).find(f => f.name === file.name)
                        if (task.isCancelled()) { return }
                        if (!bound(a) || !bound(b) || !current || current.isSymlink || (!current.isDirectory && !current.isRegular) ||
                            file.isDirectory !== current.isDirectory || current.size !== file.size || +current.modified !== +file.modified) {
                            throw new Error('源文件或连接已变化，请刷新')
                        }
                        await task.run(src, dst, target)
                    }))
                    if (task.isCancelled()) { return }
                    if (bound(a) && bound(b)) {
                        destinations.set(a.tab, { session: a.session, peer: new WeakRef(b.tab), peerSession: new WeakRef(b.session!), path: folder })
                    }
                    if (!this.closed) {
                        this.message = '已复制到 ' + target
                        if (valid() && to.path === folder && to.input === folder) {
                            if (!to.loading && !this.busy) { await this.load(to, folder) }
                            else { this.reloadPending.add(to) }
                        }
                    }
                } catch (e) {
                    if (!task.isCancelled()) {
                        task.cancel()
                        task.setStatus('失败：' + e.message)
                        task.setAction('重试', () => {
                            if (!bound(a) || !bound(b) || reserved.has(key) || reserved.size >= 64) {
                                task.setStatus('需重新打开双栏，或等待同一目标完成')
                                return
                            }
                            task.close()
                            void launch().catch(() => null)
                        })
                    }
                    throw e
                } finally { reserved.delete(key) }
            }
            submitted = true
            this.busy = false
            this.message = '已提交，可继续浏览或在传输面板管理任务'
            await launch()
        } catch (e) { this.message = '未完成：' + e.message }
        finally {
            if (!submitted) { this.busy = false }
            this.flushReload()
        }
    }
}
