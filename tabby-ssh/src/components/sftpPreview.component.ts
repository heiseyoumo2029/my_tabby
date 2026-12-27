import { Component, Input, OnChanges, OnDestroy } from '@angular/core'
import { OPEN_READ } from 'russh'
import { SFTPFile, SFTPSession } from '../session/sftp'
import { previewType, rasterMatches, readPreview, renderMarkdown } from '../session/filePreview'

@Component({
    selector: 'sftp-preview',
    template: `
        <p *ngIf="loading" translate>Loading</p>
        <div *ngIf="error" class="alert alert-warning">{{error | translate}}</div>
        <article *ngIf="html !== null" [innerHTML]="html"></article>
        <img *ngIf="image" [src]="image" [alt]="item.name" (error)="image = null; error = 'Cannot decode image'">
    `,
    styles: [':host {display:block;overflow-wrap:anywhere} img {max-width:100%;height:auto}'],
})
export class SFTPPreviewComponent implements OnChanges, OnDestroy {
    @Input() item: SFTPFile
    @Input() sftp: SFTPSession
    html: string|null = null
    image: string|null = null
    error = ''
    loading = true
    private version = 0

    async ngOnChanges (): Promise<void> {
        const version = ++this.version
        const stale = () => version !== this.version
        this.image = this.html = null
        this.error = ''
        this.loading = true
        try {
            const type = previewType(this.item.name)
            if (!type) { throw new Error('Unsupported preview format') }
            const data = await readPreview(() => this.sftp.open(this.item.fullPath, OPEN_READ), this.item.size,
                type === 'markdown' ? 512 * 1024 : 8 * 1024 * 1024, stale)
            if (stale() || !data) { return }
            if (type === 'markdown') {
                this.html = renderMarkdown(data.toString('utf8'))
            } else {
                if (!rasterMatches(type, data)) { throw new Error('Cannot decode image') }
                this.image = `data:${type};base64,${data.toString('base64')}`
            }
        } catch (e) {
            if (!stale()) { this.error = e.message }
        } finally {
            if (!stale()) { this.loading = false }
        }
    }

    ngOnDestroy (): void { this.version++ }
}
