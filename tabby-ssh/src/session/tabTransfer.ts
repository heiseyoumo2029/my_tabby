import * as russh from 'russh'
import { FileTransfer } from 'tabby-core'
import { SFTPFile, SFTPFileHandle, SFTPSession } from './sftp'
import { posix as path } from 'path'

/** A bounded-memory transfer between two already authenticated SFTP sessions. */
export class TabFileTransfer extends FileTransfer {
    private action?: { label: string, run: () => void, retry?: boolean }
    canRetry (): boolean { return !!this.action?.retry && !this.done }
    async retry (): Promise<void> { if (this.canRetry()) { this.control() } }
    private resume?: () => void
    onQueueCancel?: () => void
    private pausable = false
    setAction (label: string, run: () => void, retry = false): void { this.action = { label, run, retry } }
    enablePause (): void { this.pausable = true; this.action = undefined }
    getControlLabel (): string {
        if (this.action) { return this.action.label }
        return this.pausable && !this.done && !this.isCancelled() ? this.resume ? '继续' : '暂停' : ''
    }
    control (): void {
        if (this.action) { this.action.run(); return }
        if (!this.pausable || this.done || this.isCancelled()) { return }
        if (this.resume) { this.resume(); return }
        const previous = this.getStatus()
        this.setStatus('已暂停')
        this.paused = new Promise<void>(resolve => {
            this.resume = () => {
                this.setStatus(previous)
                this.resume = undefined
                this.paused = undefined
                resolve()
            }
        })
    }
    private paused?: Promise<void>
    yieldSlot?: (pause: Promise<void>) => Promise<void>
    private async checkpoint (): Promise<void> {
        while (this.paused && !this.isCancelled()) {
            await (this.yieldSlot ? this.yieldSlot(this.paused) : this.paused)
        }
    }
    protected done = false
    protected transferSize = 0

    constructor (private file: SFTPFile) {
        super()
        this.transferSize = file.isDirectory ? 0 : file.size
    }

    getName (): string { return this.file.name }
    getSize (): number { return this.transferSize }
    isComplete (): boolean { return this.done }
    close (): void {
        this.resume?.()
        this.onQueueCancel?.()
        this.onQueueCancel = undefined
        this.action = undefined
        // The asynchronous transfer loop owns and closes both handles.
    }

    async run (source: SFTPSession, destination: SFTPSession, destinationPath: string): Promise<void> {
        if (this.file.isDirectory) {
            await this.runDirectory(source, destination, destinationPath)
            return
        }
        await this.copyFile(source, destination, this.file.fullPath, destinationPath)
        this.done = true
    }

    private async runDirectory (source: SFTPSession, destination: SFTPSession, destinationPath: string): Promise<void> {
        // Reserve the destination before scanning, so existing directories are never merged.
        await destination.mkdir(destinationPath)
        const createdDirectories = [destinationPath]
        const createdFiles: string[] = []
        try {
            const entries: { file: SFTPFile, relative: string }[] = []
            const scan = async (folder: string, relative: string): Promise<void> => {
                if (this.isCancelled()) { throw new Error('Transfer cancelled') }
                if (this.paused) { await this.checkpoint() }
                if (this.isCancelled()) { throw new Error('Transfer cancelled') }
                if (relative.split('/').length > 128) { throw new Error('目录嵌套过深') }
                for (const file of await source.readdir(folder)) {
                    if (file.name === '.' || file.name === '..') { continue }
                    if (!file.name || path.basename(file.name) !== file.name || file.name.includes('\\')) {
                        throw new Error('Invalid remote filename')
                    }
                    if (file.isSymlink) { throw new Error('Directory contains a symbolic link') }
                    if (!file.isDirectory && file.isRegular === false) { throw new Error('目录中包含特殊文件，不支持复制') }
                    if (entries.length >= 10000) { throw new Error('目录项目超过 10000 个') }
                    const child = path.join(relative, file.name)
                    entries.push({ file, relative: child })
                    if (file.isDirectory) {
                        await scan(file.fullPath, child)
                    } else {
                        this.transferSize += file.size
                    }
                }
            }
            await scan(this.file.fullPath, '')
            for (const entry of entries) {
                if (this.paused) { await this.checkpoint() }
                if (this.isCancelled()) { throw new Error('Transfer cancelled') }
                const target = path.join(destinationPath, entry.relative)
                this.setStatus(entry.relative)
                if (entry.file.isDirectory) {
                    await destination.mkdir(target)
                    createdDirectories.push(target)
                } else {
                    await this.copyFile(source, destination, entry.file.fullPath, target)
                    createdFiles.push(target)
                }
            }
            if (this.isCancelled()) { throw new Error('Transfer cancelled') }
            this.setStatus('')
            this.done = true
        } catch (error) {
            for (const file of createdFiles.reverse()) { await destination.unlink(file).catch(() => null) }
            for (const directory of createdDirectories.reverse()) { await destination.rmdir(directory).catch(() => null) }
            throw error
        }
    }

    protected async copyFile (source: SFTPSession, destination: SFTPSession, sourcePath: string, destinationPath: string): Promise<void> {
        let input: SFTPFileHandle|null = null
        let output: SFTPFileHandle|null = null
        let created = false
        try {
            input = await source.open(sourcePath, russh.OPEN_READ)
            // SFTP v3 SSH_FXF_EXCL (0x20), together with CREATE, guarantees
            // that an existing file is never truncated or overwritten.
            output = await destination.open(destinationPath, russh.OPEN_WRITE | russh.OPEN_CREATE | 0x20)
            created = true
            while (!this.isCancelled()) {
                if (this.paused) { await this.checkpoint() }
                if (this.isCancelled()) { break }
                const chunk = await input.read()
                if (!chunk.length) {
                    break
                }
                if (this.isCancelled()) {
                    break
                }
                await output.write(chunk)
                this.increaseProgress(chunk.length)
            }
            if (this.isCancelled()) {
                throw new Error('Transfer cancelled')
            }
            await output.close()
            output = null
            await input.close()
            input = null
            if (this.isCancelled()) {
                throw new Error('Transfer cancelled')
            }
        } catch (error) {
            await output?.close().catch(() => null)
            await input?.close().catch(() => null)
            if (created) {
                await destination.unlink(destinationPath).catch(() => null)
            }
            throw error
        }
    }
}

// Session-local manifest; never merge an unrelated destination directory. Keep only
// acknowledged files, never infer success from the size of an unacknowledged file.
export class DirectoryJournal {
    entries: { file: SFTPFile, relative: string, state: 'pending'|'failed'|'unknown'|'done'|'conflict', saved?: string }[] = []
    scanned = false
    ownsRoot = false
    running = false
    marker = '.tabby-transfer-' + require('crypto').randomBytes(16).toString('hex')
    constructor (readonly folder: SFTPFile, readonly target: string) {}
    summary (): string {
        const counts = { done: 0, pending: 0, failed: 0, unknown: 0, conflict: 0 }
        for (const e of this.entries) { counts[e.state]++ }
        return `完成 ${counts.done}，待补 ${counts.pending}，失败 ${counts.failed}，未知 ${counts.unknown}，冲突 ${counts.conflict}`
    }
}

const stamp = (file: SFTPFile) => [file.isDirectory, file.isSymlink, file.size, file.modified.getTime()].join(':')
const safeName = (s: string) => !!s && s !== '.' && s !== '..' && !/[\\/\x00]/.test(s)

// Read directory entries (not stat, which can follow links). Refuse to traverse
// symlink ancestors even if the path happens to resolve back into the target.
async function checkedList (s: SFTPSession, dir: string): Promise<SFTPFile[]> {
    let p = '/'
    for (const name of dir.split('/').filter(Boolean)) {
        if (!safeName(name)) { throw new Error('目录路径无效') }
        const entry = (await s.readdir(p)).find(f => f.name === name)
        if (!entry?.isDirectory || entry.isSymlink) { throw new Error('目录已变化或含符号链接：' + dir) }
        p = path.join(p, name)
    }
    return s.readdir(p)
}

export class RepairDirectoryTransfer extends TabFileTransfer {
    constructor (readonly journal: DirectoryJournal) { super(journal.folder) }

    async run (src: SFTPSession, dst: SFTPSession, target: string): Promise<void> {
        const j = this.journal
        if (j.running || j.target !== target || !path.isAbsolute(target) || !path.isAbsolute(j.folder.fullPath)) { throw new Error('任务或路径不匹配') }
        j.running = true
        const check = () => { if (this.isCancelled()) { throw new Error('已取消；保留清单与已传文件') } }
        try {
            if (!j.scanned) {
                j.entries = []
                const scan = async (dir: string, rel: string) => {
                    if (rel.split('/').length > 64) { throw new Error('目录层级超过 64') }
                    for (const f of await checkedList(src, dir)) {
                        check()
                        if (f.name === '.' || f.name === '..') { continue }
                        if (!safeName(f.name) || f.isSymlink || (f.mode & 0o170000) && ![0o040000, 0o100000].includes(f.mode & 0o170000)) { throw new Error('不支持链接或特殊文件：' + f.name) }
                        if (j.entries.length >= 10000) { throw new Error('单个清单最多 10000 项') }
                        const relative = path.join(rel, f.name)
                        j.entries.push({ file: f, relative, state: 'pending' })
                        if (f.isDirectory) { await scan(path.join(dir, f.name), relative) }
                    }
                }
                await scan(j.folder.fullPath, '')
                j.scanned = true
            }
            check()
            await checkedList(dst, path.dirname(target))
            if (!j.ownsRoot) {
                await dst.mkdir(target)
                const marker = await dst.open(path.join(target, j.marker), russh.OPEN_WRITE | russh.OPEN_CREATE | 0x20)
                await marker.close()
                j.ownsRoot = true
            }
            const marker = (await checkedList(dst, target)).find(f => f.name === j.marker)
            if (!marker || marker.isSymlink || marker.isDirectory || marker.size !== 0) { throw new Error('目的目录标记已变化，不继续写入') }
            this.transferSize = j.entries.reduce((n, e) => n + (e.file.isDirectory ? 0 : e.file.size), 0)
            // Per-directory maps are valid for this pass only. Reconnect always
            // re-lists the tree and revalidates completed destinations.
            const sourceDirs = new Map<string, Map<string, SFTPFile>>()
            const targetDirs = new Map<string, Map<string, SFTPFile>>()
            const lookup = async (s: SFTPSession, dirs: Map<string, Map<string, SFTPFile>>, dir: string, name: string) => {
                if (!dirs.has(dir)) { dirs.set(dir, new Map((await checkedList(s, dir)).map(f => [f.name, f]))) }
                return dirs.get(dir)!.get(name)
            }
            const blocked = new Set<string>()
            for (const e of j.entries) {
                check()
                const relParent = path.dirname(e.relative)
                if (blocked.has(relParent)) { e.state = 'conflict'; if (e.file.isDirectory) { blocked.add(e.relative) }; continue }
                const parent = path.join(target, relParent), dest = path.join(target, e.relative)
                this.setStatus(e.relative)
                const source = await lookup(src, sourceDirs, path.join(j.folder.fullPath, relParent), e.file.name)
                const existing = await lookup(dst, targetDirs, parent, e.file.name)
                if (!source || source.isSymlink || source.isDirectory !== e.file.isDirectory ||
                    (!source.isDirectory && stamp(source) !== stamp(e.file))) {
                    e.state = 'conflict'; if (e.file.isDirectory) { blocked.add(e.relative) }; continue
                }
                if (existing) {
                    if (e.saved && !existing.isSymlink && (e.file.isDirectory ? existing.isDirectory : stamp(existing) === e.saved)) {
                        e.state = 'done'
                        if (!e.file.isDirectory) { this.increaseProgress(e.file.size) }
                        continue
                    }
                    e.state = 'conflict'; if (e.file.isDirectory) { blocked.add(e.relative) }; continue
                }
                check()
                e.saved = undefined
                e.state = 'unknown'
                if (e.file.isDirectory) { await dst.mkdir(dest); e.saved = 'directory' } else {
                    try {
                        await this.copyFile(src, dst, path.join(j.folder.fullPath, e.relative), dest)
                    } catch (error) {
                        try {
                            const listing = await checkedList(dst, parent)
                            if (!listing.some(f => f.name === e.file.name)) { e.state = 'failed' }
                        } catch { /* Lost acknowledgement: retain unknown until an explicit retry. */ }
                        throw error
                    }
                    const written = await dst.stat(dest)
                    const after = await src.stat(path.join(j.folder.fullPath, e.relative))
                    if (written.size !== e.file.size || stamp(after) !== stamp(e.file)) { e.state = 'conflict'; continue }
                    e.saved = stamp(written)
                }
                e.state = 'done'
            }
            check()
            if (j.entries.some(e => e.state !== 'done')) { throw new Error('存在变化或冲突；未覆盖同名文件') }
            await dst.unlink(path.join(target, j.marker))
            this.done = true
        } finally { j.running = false }
    }
}
