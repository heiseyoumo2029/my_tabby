import { Component, ElementRef, Input, OnChanges, OnDestroy, ViewChild } from '@angular/core'
import { OPEN_READ } from 'russh'
import { SFTPFile, SFTPSession } from '../session/sftp'
import { previewType, rasterMatches, readPreview, renderMarkdown } from '../session/filePreview'

@Component({
    selector: 'sftp-preview',
    template: `
        <p *ngIf="loading" translate>Loading</p>
        <div *ngIf="error" class="alert alert-warning">{{error | translate}}</div>
        <article class="markdown-document" *ngIf="html !== null" [innerHTML]="html"></article>
        <ng-container *ngIf="code as source">
            <small>{{source.label}}</small>
            <pre class="source">{{source.before}}<mark #match *ngIf="source.match !== null">{{source.match}}</mark>{{source.after}}</pre>
        </ng-container>
        <img *ngIf="image" [src]="image" [alt]="item.name" (error)="image = null; error = 'Cannot decode image'">
    `,
    styleUrls: ['./sftpPreview.component.scss'],
})
export class SFTPPreviewComponent implements OnChanges, OnDestroy {
    @Input() item: SFTPFile
    @Input() sftp: SFTPSession
    @Input() line?: number
    @ViewChild('match') set match (el: ElementRef<HTMLElement>|undefined) {
        if (el) { requestAnimationFrame(() => el.nativeElement.scrollIntoView({ block: 'center' })) }
    }
    code: { before: string, match: string|null, after: string, label: string }|null = null
    html: string|null = null
    image: string|null = null
    error = ''
    loading = true
    private version = 0

    async ngOnChanges (): Promise<void> {
        const version = ++this.version
        const stale = () => version !== this.version
        this.image = this.html = null
        this.code = null
        this.error = ''
        this.loading = true
        try {
            const type = previewType(this.item.name)
            if (!type) { throw new Error('Unsupported preview format') }
            const data = await readPreview(() => this.sftp.open(this.item.fullPath, OPEN_READ), this.item.size,
                type === 'markdown' || type === 'code' ? 512 * 1024 : 8 * 1024 * 1024, stale)
            if (stale() || !data) { return }
            if (type === 'code' || type === 'markdown' && this.line) {
                if (data.includes(0)) { throw new Error('不支持预览二进制文件') }
                const text = data.toString('utf8').replace(/\r\n?/g, '\n')
                const lines = text.split('\n')
                const n = this.line ?? 0
                this.code = n > 0 && n <= lines.length ? {
                    before: n > 1 ? lines.slice(0, n - 1).join('\n') + '\n' : '',
                    match: lines[n - 1] || ' ', after: n < lines.length ? '\n' + lines.slice(n).join('\n') : '',
                    label: '第 ' + n + ' 行 · 共 ' + lines.length + ' 行',
                } : { before: text, match: null, after: '', label: (n ? '行号越界 · ' : '') + lines.length + ' 行' }
            } else if (type === 'markdown') {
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
