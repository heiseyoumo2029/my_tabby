import { Component, ElementRef, EventEmitter, Input, OnChanges, OnDestroy, Output, ViewChild } from '@angular/core'
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser'
import { OPEN_READ } from 'russh'
import { SFTPFile, SFTPSession } from '../session/sftp'
import { looksLikePDF, previewLimit, previewType, rasterMatches, readPreview, renderMarkdown } from '../session/filePreview'

@Component({
    selector: 'sftp-preview',
    template: `
        <p *ngIf="loading" translate>Loading</p>
        <div *ngIf="error" class="alert alert-warning">{{error | translate}}</div>
        <ssh-markdown-reader *ngIf="html !== null" [html]="html" [links]="links" [item]="item" [sftp]="sftp"
            (follow)="follow.emit($event)" [reload]="reload"></ssh-markdown-reader>
        <iframe *ngIf="pdf" name="tabby-pdf-preview" [title]="item.name" [src]="pdf" referrerpolicy="no-referrer"></iframe>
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
    @Output() follow = new EventEmitter<string>()
    links: string[] = []
    @ViewChild('match') set match (el: ElementRef<HTMLElement>|undefined) {
        if (el) { requestAnimationFrame(() => el.nativeElement.scrollIntoView({ block: 'center' })) }
    }
    code: { before: string, match: string|null, after: string, label: string }|null = null
    html: string|null = null
    image: string|null = null
    pdf: SafeResourceUrl|null = null
    private pdfURL?: string
    error = ''
    loading = true
    private version = 0

    constructor (private sanitizer: DomSanitizer) {}

    private releasePDF (): void {
        this.pdf = null
        if (this.pdfURL) { URL.revokeObjectURL(this.pdfURL); this.pdfURL = undefined }
    }

    reload = async (file: SFTPFile): Promise<void> => {
        if (file.fullPath === this.item.fullPath) { await this.load(file, true) }
    }

    ngOnChanges (): Promise<void> { return this.load(this.item, false) }

    private async load (file: SFTPFile, refresh: boolean): Promise<void> {
        const version = ++this.version
        const stale = () => version !== this.version
        this.releasePDF()
        this.image = null
        if (!refresh) { this.html = null }
        this.code = null
        this.error = ''
        this.loading = !refresh
        try {
            const type = previewType(file.name)
            if (!type) { throw new Error('Unsupported preview format') }
            if (type === 'application/pdf' && !navigator.pdfViewerEnabled) {
                throw new Error('当前环境没有内置 PDF 阅读器，请使用下载按钮')
            }
            const data = await readPreview(() => this.sftp.open(file.fullPath, OPEN_READ), file.size, previewLimit(type), stale)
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
            } else if (type === 'application/pdf') {
                if (!looksLikePDF(data)) { throw new Error('PDF 文件格式错误或不完整，请下载后检查') }
                // Only a local, fixed-MIME Blob can reach this frame. Never trust a remote path or URL.
                this.pdfURL = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: 'application/pdf' }))
                this.pdf = this.sanitizer.bypassSecurityTrustResourceUrl(this.pdfURL)
            } else if (type === 'markdown') {
                const links: string[] = []
                this.html = renderMarkdown(data.toString('utf8'), links)
                this.links = links
                if (refresh) { Object.assign(this.item, { size: file.size, modified: file.modified }) }
            } else {
                if (!rasterMatches(type, data)) { throw new Error('Cannot decode image') }
                this.image = `data:${type};base64,${data.toString('base64')}`
            }
        } catch (e) {
            if (!stale()) { this.error = e.message }
            if (refresh && !stale()) { throw e }
        } finally {
            if (!stale()) { this.loading = false }
        }
    }

    ngOnDestroy (): void { this.version++; this.releasePDF() }
}
