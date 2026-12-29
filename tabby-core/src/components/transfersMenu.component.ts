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
