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
interface Side {
    src?: Source
    sftp?: SFTPSession
    version: number
    path: string
    input: string
    loading: boolean
    files: SFTPFile[]
    error: string
}

@Component({
    selector: 'ssh-dual-files',
    templateUrl: './dualFiles.component.pug',
    styles: [`
        .panels { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:1rem; }
        .panel { border:1px solid #8886; padding:.5rem; border-radius:.4rem; }
        .entries { height:48vh; overflow:auto; }
        .entry { display:flex; align-items:center; gap:.25rem; border-bottom:1px solid #8883; padding:.25rem; }
        .entry[draggable=true] { cursor:grab; }
        .entry > :first-child { flex:1; min-width:0; overflow-wrap:anywhere; text-align:left; }
        .drop { outline:2px dashed var(--bs-primary); }
        @media (max-width:600px) { .panels { grid-template-columns:1fr; } .entries { height:20vh; } }
    `],
})
export class DualFilesComponent implements OnDestroy {
    sources: Source[] = []
    sides: Side[] = [0, 1].map(() => ({ version: 0, path: '/', input: '/', loading: false, files: [], error: '' }))
    dragging?: { from: Side, file: SFTPFile }
    busy = false
    message = ''
    private closed = false

    constructor (public modal: NgbActiveModal, private app: AppService, private platform: PlatformService, private keys: HotkeysService) {}

    ngOnInit (): void {
        this.keys.disable()
        this.sources = sshTabs(this.app).filter(t => t.session?.open && t.sshSession?.open).map(source)
        this.sides.forEach((side, i) => {
            if (this.sources[i]) { void this.change(side, this.sources[i]) }
        })
    }

    ngOnDestroy (): void { this.closed = true; this.keys.enable() }

    private live (s: Source): boolean {
        return !this.closed && sshTabs(this.app).includes(s.tab) && s.tab.session === s.session && !!s.session?.open &&
            s.tab.sshSession === s.ssh && !!s.ssh?.open
    }

    async change (side: Side, src: Source): Promise<void> {
        if (this.busy) { return }
        this.dragging = undefined
        side.src = src
        side.sftp = undefined
        side.files = []
        side.input = side.path = src.tab.sftpPath || '/'
        await this.load(side, side.path)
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
            side.path = side.input = folder
            side.sftp = client
            side.files = files.filter(f => f.name && f.name !== '.' && f.name !== '..' && path.join(folder, f.name) === f.fullPath &&
                !/[\\/\x00-\x1f]/.test(f.name)).sort((a,b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name))
        } catch (e) {
            if (version === side.version) { side.error = e.message; side.input = side.path }
        } finally { if (version === side.version) { side.loading = false } }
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
            const current = await src.stat(file.fullPath)
            if (!valid() || (!current.isDirectory && !current.isRegular) || file.isDirectory !== current.isDirectory ||
                current.size !== file.size || +current.modified !== +file.modified) { throw new Error('源文件或连接已变化，请刷新') }
            const task = new TabFileTransfer(current)
            this.platform.registerFileTransfer(task)
            try {
                await FileTransfer.during(task, file.name, () => task.run(src, dst, target))
            } catch (e) {
                if (!task.isCancelled()) { task.cancel() }
                throw e
            }
            this.message = '已复制到 ' + target
            this.busy = false
            if (valid()) { await this.load(to, to.path) }
        } catch (e) { this.message = '未完成：' + e.message }
        finally { this.busy = false }
    }
}
