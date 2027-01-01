import * as fs from 'fs/promises'
import { constants } from 'fs'
import * as path from 'path'
import { createHash, randomBytes } from 'crypto'
import { FileTransfer } from 'tabby-core'
import type { AuthenticatedSSHClient } from 'russh'
import { BLOCK, TransferPeer } from './peer'

type Direction = 'upload'|'download'
const nofollow = constants.O_NOFOLLOW ?? 0
function must (ok: unknown, reason: string): asserts ok {
    if (!ok) { throw new Error(reason) }
}
async function localInfo (file: fs.FileHandle) {
    const s = await file.stat({ bigint: true })
    must(s.isFile(), '所选文件不是普通文件')
    const id = s.dev + ':' + s.ino
    return { id, stamp: [id, s.size, s.mtimeNs, s.ctimeNs].join(':'), size: Number(s.size), links: Number(s.nlink) }
}
async function readBlock (file: fs.FileHandle, pos: number, length: number): Promise<Buffer> {
    const data = Buffer.alloc(length)
    let n = 0
    while (n < length) {
        const { bytesRead } = await file.read(data, n, length - n, pos + n)
        must(bytesRead, '源文件意外结束')
        n += bytesRead
    }
    return data
}

export interface Checkpoint {
    direction: Direction
    local: string
    remote: string
    token: string
    stageId: string
    sourceStamp: string
    size: number
    offset: number
    digest: string
}

export function checkedCheckpoint (item: Checkpoint): Checkpoint {
    must(item && ['upload','download'].includes(item.direction) && typeof item.local === 'string' && path.isAbsolute(item.local) &&
        typeof item.remote === 'string' && path.posix.isAbsolute(item.remote) && !/[\x00-\x1f]/.test(item.local + item.remote) &&
        /^[0-9a-f]{32}$/.test(item.token) && /^\d+:\d+$/.test(item.stageId) && /^\d+:\d+:\d+:-?\d+:-?\d+$/.test(item.sourceStamp) &&
        Number.isSafeInteger(item.size) && Number.isSafeInteger(item.offset) && item.offset > 0 && item.offset <= item.size &&
        (item.offset === item.size || item.offset % BLOCK === 0) && /^[a-f0-9]{64}$/.test(item.digest), '断点信息无效')
    return item
}

/** Only acknowledged bytes enter the running source digest. */
export class ResumableTransfer extends FileTransfer {
    private token = randomBytes(16).toString('hex')
    private stage = path.join(path.dirname(this.local), '.tabby-' + this.token + '.part')
    private stageId = ''
    private sourceStamp = ''
    private size = 0
    private hash = createHash('sha256')
    private busy = false
    private exporting = false
    private resumeDigest = ''
    private verifyRemote = false
    saveRecord?: (state: Checkpoint) => Promise<boolean>

    checkpoint (): Checkpoint {
        must(!this.busy && !this.isComplete() && !this.isCancelled() && !this.resumeDigest, '请先暂停并完成断点验证')
        return checkedCheckpoint({direction:this.direction, local:this.local, remote:this.remote, token:this.token,
            stageId:this.stageId, sourceStamp:this.sourceStamp, size:this.size, offset:this.getCompletedBytes(),
            digest:this.hash.copy().digest('hex')})
    }

    restore (item: Checkpoint): void {
        checkedCheckpoint(item)
        must(!this.busy && !this.stageId && item.local === this.local && item.remote === this.remote && item.direction === this.direction, '断点目标不匹配')
        this.token = item.token
        this.stage = path.join(path.dirname(this.local), '.tabby-' + this.token + '.part')
        this.stageId = item.stageId
        this.sourceStamp = item.sourceStamp
        this.size = item.size
        this.resumeDigest = item.digest
        this.verifyRemote = !this.isDownload()
        this.increaseProgress(item.offset)
    }

    canExportCheckpoint (): boolean {
        return !!this.saveRecord && !this.busy && !this.exporting && !!this.stageId && this.getCompletedBytes() > 0 &&
            !this.resumeDigest && !this.isComplete() && !this.isCancelled()
    }
    async exportCheckpoint (): Promise<void> {
        if (!this.canExportCheckpoint()) { return }
        this.exporting = true
        try {
            if (await this.saveRecord!(this.checkpoint())) { this.setStatus('已保存加密断点 · 请勿取消或删除临时文件') }
        } catch (e) { this.report(e.message) } finally { this.exporting = false }
    }

    private async rehash (file: fs.FileHandle): Promise<void> {
        this.setStatus('核对已传部分')
        const hash = createHash('sha256')
        const offset = this.getCompletedBytes()
        for (let i = 0; i < offset; i += BLOCK) {
            must(!this.paused && !this.isCancelled(),'断点验证已暂停')
            hash.update(await readBlock(file,i,Math.min(BLOCK,offset-i)))
        }
        must(hash.copy().digest('hex') === this.resumeDigest,'断点前缀校验失败')
        this.hash = hash
        this.resumeDigest = ''
    }
    private paused = false
    private committing = false
    private peer?: TransferPeer

    constructor (
        private direction: Direction, private local: string, private remote: string,
        private connect: () => AuthenticatedSSHClient, private report: (error: string) => void,
        private checkSftp?: (path: string, size: number, mtime: number) => Promise<void>,
    ) { super() }

    getName (): string { return path.basename(this.local) }
    getSize (): number { return this.size }
    isDownload (): boolean { return this.direction === 'download' }
    getLocalPath (): string|null { return this.isDownload() && this.isComplete() ? this.local : null }
    canRemove (): boolean { return !this.committing && !this.exporting }
    isComplete (): boolean { return this.getCompleted() }
    getControlLabel (): string {
        if (this.isComplete() || this.isCancelled() || this.committing || this.exporting) { return '' }
        return this.busy ? (this.paused ? '' : '暂停') : '继续'
    }

    control (): void {
        if (this.busy && !this.committing) {
            this.paused = true
            this.setStatus('正在暂停')
        } else { void this.run() }
    }

    close (): void {
        // Cancel at a chunk boundary, never in the middle of the final hard link.
        this.paused = true
        if (!this.busy) { void this.discard() }
    }

    private async discard (): Promise<void> {
        if (!this.stageId || this.isComplete()) { return }
        let peer: TransferPeer|undefined
        try {
            if (this.isDownload()) {
                const s = await fs.lstat(this.stage, { bigint: true })
                must(s.isFile() && s.dev + ':' + s.ino === this.stageId, '临时文件已被替换')
                await fs.unlink(this.stage)
            } else {
                peer = new TransferPeer(this.connect())
                await peer.start({ ...this.setup(), discard: true })
                await peer.request({ op: 'discard' })
            }
        } catch (e) {
            const part = this.isDownload() ? this.stage : path.posix.join(path.posix.dirname(this.remote), '.tabby-' + this.token + '.part')
            this.report('未能清理临时文件：' + part + '；' + e.message)
        } finally { peer?.close() }
    }

    private setup () {
        return { direction: this.direction, path: this.remote, token: this.token, id: this.stageId || null,
            digest: this.sourceStamp && this.getCompletedBytes() === this.size ? this.hash.copy().digest('hex') : null }
    }

    private interrupted = false
    canRetry (): boolean {
        return this.interrupted && !this.busy && !this.exporting && !this.isComplete() && !this.isCancelled()
    }
    async retry (): Promise<void> { if (this.canRetry()) { await this.run() } }

    async run (): Promise<void> {
        if (this.busy || this.exporting || this.isComplete() || this.isCancelled()) { return }
        this.busy = true
        this.interrupted = false
        this.paused = false
        this.setStatus('正在连接')
        try {
            await FileTransfer.during(this, this.getName(), () => this.attempt())
        } catch (e) {
            if (!this.isCancelled()) {
                this.interrupted = !this.paused
                this.setStatus('已中断：' + e.message)
                this.report(e.message)
            }
        } finally {
            this.peer?.close()
            this.peer = undefined
            this.busy = false
            this.committing = false
            if (this.isCancelled()) { await this.discard() }
            else if (this.paused && !this.isComplete()) { this.setStatus('已暂停') }
        }
    }

    private async attempt (): Promise<void> {
        const down = this.isDownload()
        const peer = this.peer = new TransferPeer(this.connect())
        let file: fs.FileHandle|undefined
        try {
            if (!down) {
                file = await fs.open(this.local, constants.O_RDONLY | nofollow | (constants.O_NONBLOCK ?? 0))
                this.checkSource(await localInfo(file))
                if (this.resumeDigest) { await this.rehash(file) }
            } else {
                // Refuse even a dangling symlink; final publication also checks atomically.
                await fs.lstat(this.local).then(() => { throw new Error('目标文件已存在，请另选文件名') },
                    e => { if (e.code !== 'ENOENT') { throw e } })
            }
            let remote
            try { remote = await peer.start(this.setup()) } catch (e) {
                // If creation succeeded but its first receipt was lost, never adopt an
                // unidentified file. A retry uses a different exclusive staging name.
                if (!down && !this.stageId) { this.token = randomBytes(16).toString('hex') }
                throw e
            }
            if (!down && remote?.published === true) {
                must(this.stageId && this.getCompletedBytes() === this.size, '无效的完成回执')
                this.finish()
                return
            }
            must(remote && typeof remote.id === 'string' && remote.id && Number.isSafeInteger(remote.size) && remote.size >= 0, '远端文件信息无效')
            if (down) {
                this.checkSource(remote)
                await this.checkSftp?.(this.remote, remote.size, remote.mtime)
                file = await fs.open(this.stage, constants.O_RDWR | nofollow | (this.stageId ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600)
            }
            const local = await localInfo(file!)
            const stage = down ? local : remote
            must(!this.stageId || this.stageId === stage.id, '临时文件已被替换')
            this.stageId = stage.id
            if (!down) {
                // Random stage must also be visible in the selected SFTP directory,
                // before any user data is written to it.
                await this.checkSftp?.(path.posix.join(path.posix.dirname(this.remote), '.tabby-' + this.token + '.part'), remote.size, remote.mtime)
            }
            const offset = this.getCompletedBytes()
            must(stage.size >= offset && stage.size <= Math.min(this.size, offset + BLOCK), '临时文件大小与断点不一致')
            if (down) {
                must(local.links === 1, '临时文件不再独占')
                if (this.resumeDigest) { await this.rehash(file!) }
            }

            if (this.verifyRemote) {
                const digest = await peer.request({ op:'prefix', size:offset }, true)
                must(digest === this.hash.copy().digest('hex'), '远端断点前缀校验失败')
                this.verifyRemote = false
            }
            this.setStatus(down ? '下载中' : '上传中')
            while (!this.paused && this.getCompletedBytes() < this.size) {
                const pos = this.getCompletedBytes()
                const n = Math.min(BLOCK, this.size - pos)
                let data: Buffer
                if (down) {
                    const encoded = await peer.request({ op: 'read', offset: pos, size: n })
                    must(typeof encoded === 'string', '无效的数据块')
                    data = Buffer.from(encoded, 'base64')
                    must(data.length === n, '源文件大小已变化')
                    let written = 0
                    while (written < n) {
                        const r = await file!.write(data, written, n - written, pos + written)
                        must(r.bytesWritten, '本地文件写入失败')
                        written += r.bytesWritten
                    }
                    await file!.datasync()
                } else {
                    data = await readBlock(file!, pos, n)
                    must(await peer.request({ op: 'write', offset: pos, data: data.toString('base64') }) === pos + n, '远端偏移回执无效')
                }
                this.hash.update(data)
                this.increaseProgress(n)
            }
            if (this.paused) {
                await peer.request({ op: 'pause' })
                return
            }
            this.committing = true
            this.setStatus('校验并保存')
            const expected = this.hash.copy().digest('hex')
            if (down) {
                must(await peer.request({ op: 'verify' }) === true, '源文件已变化')
                const actual = createHash('sha256')
                for (let p = 0; p < this.size; p += BLOCK) {
                    actual.update(await readBlock(file!, p, Math.min(this.size - p, BLOCK)))
                }
                const end = await localInfo(file!)
                must(actual.digest('hex') === expected && end.size === this.size && end.links === 1, '下载内容校验失败')
                const st = await fs.lstat(this.stage, { bigint: true })
                must(st.isFile() && st.dev + ':' + st.ino === this.stageId, '临时文件已被替换')
                await fs.link(this.stage, this.local)
                this.finish()
                await file!.close()
                file = undefined
                await fs.unlink(this.stage).catch(e => this.report('已下载，但临时文件未清理：' + e.message))
            } else {
                this.checkSource(await localInfo(file!))
                must(await peer.request({ op: 'publish', size: this.size, digest: expected }, true) === true, '未收到发布回执')
                this.finish()
            }
        } finally { await file?.close() }
    }

    private checkSource (info: { size: number, stamp: string }): void {
        must(typeof info.stamp === 'string' && info.stamp && Number.isSafeInteger(info.size) && info.size >= 0, '文件信息无效')
        must(!this.sourceStamp || info.stamp === this.sourceStamp && this.size === info.size, '源文件已变化，请移除任务并重新传输')
        this.size = info.size
        this.sourceStamp = info.stamp
    }

    private finish (): void { this.setCompleted(true); this.setStatus('已完成') }
}
