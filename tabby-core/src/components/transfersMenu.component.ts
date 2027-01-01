import { Component, Input, Output, EventEmitter, HostBinding } from '@angular/core'
import { TranslateService } from '@ngx-translate/core'
import { ConfigService } from '../services/config.service'
import { DirectoryDownload, FileDownload, FileTransfer, PlatformService } from '../api/platform'

/** @hidden */
@Component({
    selector: 'transfers-menu',
    templateUrl: './transfersMenu.component.pug',
    styleUrls: ['./transfersMenu.component.scss'],
})
export class TransfersMenuComponent {
    @Input() pinned = false
    @Output() pinChange = new EventEmitter<boolean>()
    @Input() transfers: FileTransfer[]
    @Output() transfersChange = new EventEmitter<FileTransfer[]>()
    @HostBinding('class.vibrant') get isVibrant (): boolean {
        return this.config.store.appearance.vibrancy
    }

    constructor (
        private config: ConfigService,
        private platform: PlatformService,
        private translate: TranslateService,
    ) { }

    historyOpen = false
    filter = ''
    state = ''
    retrying = false
    retryMessage = ''
    get history () {
        const q = this.filter.trim().toLowerCase()
        return FileTransfer.history.filter(r => (!this.state || this.state === r.status) && r.name.toLowerCase().includes(q))
    }
    clearHistory (): void { FileTransfer.history.length = 0 }
    get retryable (): FileTransfer[] { return this.transfers.filter(t => t.canRetry?.()) }

    async retryFailed (): Promise<void> {
        if (this.retrying) { return }
        const jobs = this.retryable.map(t => ({t,attempt:t.attemptNumber}))
        if (!jobs.length) { return }
        this.retrying = true
        this.retryMessage = ''
        try {
            const answer = await this.platform.showMessageBox({ type:'warning', message:'重试 ' + jobs.length + ' 个失败任务？',
                detail:jobs.slice(0,12).map(j => j.t.getName()).join('\n').slice(0,800) +
                    '\n仅重试仍在列表、支持重试的失败任务。已暂停或取消的任务不会启动。',
                buttons:['取消','重试'], defaultId:0,cancelId:0 })
            if (answer.response !== 1) { return }
            let skipped = 0
            const worker = async () => {
                while (jobs.length) {
                    const {t,attempt} = jobs.shift()!
                    if (!this.transfers.includes(t) || t.attemptNumber !== attempt || !t.canRetry()) { skipped++; continue }
                    try { await t.retry() } catch { skipped++ }
                }
            }
            await Promise.all([worker(),worker()])
            this.retryMessage = '已处理重试请求，跳过 ' + skipped + ' 项；结果请查看传输列表。'
        } catch (e) { this.retryMessage = e.message } finally { this.retrying = false }
    }

    isDownload (transfer: FileTransfer): boolean {
        return transfer.isDownload()
    }

    getProgress (transfer: FileTransfer): number {
        if (!transfer.getSize()) {
            return transfer.isComplete() ? 100 : 0
        }
        return Math.round(100 * transfer.getCompletedBytes() / transfer.getSize())
    }

    showTransfer (transfer: FileTransfer): void {
        const localPath = transfer.getLocalPath()
        if (!localPath || transfer.isCancelled()) {
            return
        }
        if (transfer instanceof DirectoryDownload) {
            this.platform.openPath(localPath)
        } else if (transfer instanceof FileDownload || transfer.isDownload?.()) {
            this.platform.showItemInFolder(localPath)
        }
    }

    removeTransfer (transfer: FileTransfer): void {
        if (!transfer.canRemove()) { return }
        if (!transfer.isComplete()) {
            transfer.cancel()
        }
        this.transfers = this.transfers.filter(x => x !== transfer)
        this.transfersChange.emit(this.transfers)
    }

    async removeAll (): Promise<void> {
        if (this.transfers.some(x => !x.isComplete())) {
            if ((await this.platform.showMessageBox({
                type: 'warning',
                message: this.translate.instant('There are active file transfers'),
                buttons: [
                    this.translate.instant('Abort all'),
                    this.translate.instant('Do not abort'),
                ],
                defaultId: 1,
                cancelId: 1,
            })).response === 1) {
                return
            }
        }
        for (const t of this.transfers) {
            this.removeTransfer(t)
        }
    }
}
