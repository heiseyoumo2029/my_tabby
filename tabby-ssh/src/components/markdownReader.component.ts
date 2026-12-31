import { Component, ElementRef, EventEmitter, Input, OnChanges, OnDestroy, Output, ViewChild } from '@angular/core'
import { PlatformService } from 'tabby-core'
import { SFTPFile, SFTPSession } from '../session/sftp'

const offsets = new WeakMap<SFTPFile, number>()

@Component({
    selector: 'ssh-markdown-reader',
    template: `
        <div class="reader-bar">
            <select class="form-select form-select-sm" aria-label="章节目录" #toc (change)="jump(toc.value); toc.value = ''">
                <option value="">章节 ({{headings.length}})</option>
                <option *ngFor="let h of headings; index as i" [value]="i">{{h}}</option>
            </select>
            <input type="search" class="form-control form-control-sm" placeholder="文内搜索" aria-label="文内搜索"
                [ngModel]="query" (ngModelChange)="search($event)" (keydown.enter)="advance($event)">
            <button class="btn btn-sm btn-link" *ngIf="query" (click)="next(1)" title="下一处">{{matches.length ? cursor + 1 : 0}}/{{matches.length}}</button>
            <select class="form-select form-select-sm" aria-label="阅读背景" [(ngModel)]="mode">
                <option value="">跟随</option><option value="night">深色</option><option value="paper">浅色</option><option value="warm">护眼</option>
            </select>
            <button class="btn btn-sm btn-secondary" (click)="refresh()" [disabled]="checking">刷新</button>
            <label><input type="checkbox" [ngModel]="auto" (ngModelChange)="setAuto($event)"> 5 秒自动刷新</label>
            <small *ngIf="warning" role="alert">{{warning}}</small>
        </div>
        <article #body class="markdown-document" [attr.data-mode]="mode" [innerHTML]="html"
            (click)="activate($event)" (keydown.enter)="activate($event)"></article>`,
    styleUrls: ['./sftpPreview.component.scss'],
    styles: [`
        .reader-bar { position: sticky; top: 0; z-index: 1; display: flex; flex-wrap: wrap; align-items: center;
            gap: .35rem; padding: .3rem 0; background: var(--bs-body-bg,#20242a); }
        .reader-bar > select, .reader-bar > input { width: 6rem; flex: 1; }
        .reader-bar label { white-space: nowrap; }
        article[data-mode=night] { background:#121923; --bs-body-color:#e5edfa; }
        article[data-mode=paper] { background:white; --bs-body-color:#20262d; }
        article[data-mode=warm] { background:#f7efd9; --bs-body-color:#443729; }
        :host ::ng-deep .doc-link { text-decoration:underline; cursor:pointer; }
        :host ::ng-deep mark.current { background:#ff9b39; color:#151515; }
        :host ::ng-deep .markdown-document :is(h1,h2,h3,h4,h5,h6,mark) { scroll-margin-top: 7rem; }
    `],
})
export class MarkdownReaderComponent implements OnChanges, OnDestroy {
    @Input() html: string
    @Input() links: string[]
    @Input() item: SFTPFile
    @Input() sftp: SFTPSession
    @Input() reload: (file: SFTPFile) => Promise<void>
    @Output() follow = new EventEmitter<string>()
    @ViewChild('body', { static: true }) body: ElementRef<HTMLElement>
    headings: string[] = []
    mode = ''
    auto = false
    checking = false
    warning = ''
    query = ''
    matches: HTMLElement[] = []
    cursor = 0
    private timer?: ReturnType<typeof setInterval>
    private frame = 0
    private closed = false
    private scroller?: HTMLElement
    private remember = () => { if (this.scroller) { offsets.set(this.item, this.scroller.scrollTop) } }

    constructor (private platform: PlatformService) {}

    ngAfterViewInit (): void {
        this.scroller = this.body.nativeElement.closest<HTMLElement>('.preview-body') ?? undefined
        this.scroller?.addEventListener('scroll', this.remember)
    }

    setAuto (value: boolean): void {
        this.auto = value
        clearInterval(this.timer)
        if (value) {
            this.timer = setInterval(() => {
                if (!document.hidden && this.body.nativeElement.getClientRects().length) { void this.refresh(false) }
            }, 5000)
        }
    }

    ngOnChanges (): void {
        cancelAnimationFrame(this.frame)
        const top = offsets.get(this.item) ?? 0
        this.frame = requestAnimationFrame(() => {
            const body = this.body.nativeElement
            this.headings = Array.from(body.querySelectorAll('h1,h2,h3,h4,h5,h6'), h =>
                '　'.repeat(Number(h.tagName[1]) - 1) + (h.textContent ?? '').slice(0, 100))
            body.querySelectorAll<HTMLElement>('span[class^="doc-ref-"]').forEach(link => {
                const name = this.links[Number(link.classList[0].slice(8))]
                if (!name) { return }
                link.classList.add('doc-link')
                link.tabIndex = 0
                link.title = name
                link.setAttribute('role', 'link')
            })
            body.querySelectorAll('pre').forEach(pre => {
                if (pre.previousElementSibling?.classList.contains('copy-code')) { return }
                const button = document.createElement('button')
                button.className = 'copy-code btn btn-sm btn-secondary'
                button.type = 'button'
                button.textContent = '复制代码'
                pre.before(button)
            })
            this.search(this.query, false)
            if (this.scroller) { this.scroller.scrollTop = top }
        })
    }

    ngOnDestroy (): void {
        this.closed = true
        this.scroller?.removeEventListener('scroll', this.remember)
        cancelAnimationFrame(this.frame)
        clearInterval(this.timer)
    }

    async refresh (force = true): Promise<void> {
        if (this.checking || this.closed) { return }
        this.checking = true
        const item = this.item
        try {
            const file = await this.sftp.stat(item.fullPath)
            if (this.closed || item !== this.item || !force && !this.auto) { return }
            if (!file.isRegular) { throw new Error() }
            this.warning = ''
            if (force || file.size !== item.size || +file.modified !== +item.modified) { await this.reload(file) }
        } catch { this.warning = '读取失败，已暂停'; this.setAuto(false) }
        finally { this.checking = false }
    }

    activate (event: Event): void {
        const el = (event.target as HTMLElement).closest<HTMLElement>('.copy-code,.doc-link')
        if (!el) { return }
        event.preventDefault()
        if (el.classList.contains('copy-code')) {
            this.platform.setClipboard({ text: el.nextElementSibling?.textContent ?? '' })
            el.textContent = '已复制'
        } else {
            const name = this.links[Number(el.classList[0].slice(8))]
            if (name) { this.follow.emit(name) }
        }
    }

    jump (index: string): void {
        if (index) { this.body.nativeElement.querySelectorAll('h1,h2,h3,h4,h5,h6')[Number(index)]?.scrollIntoView() }
    }

    search (query: string, scroll = true): void {
        this.query = query
        const body = this.body.nativeElement
        for (const m of this.matches) { m.replaceWith(m.textContent ?? '') }
        body.normalize()
        this.matches = []
        this.cursor = 0
        if (!query || query.length > 256) { return }
        const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
        const nodes: Text[] = []
        while (walker.nextNode()) { nodes.push(walker.currentNode as Text) }
        for (const text of nodes) {
            if (text.parentElement?.closest('button')) { continue }
            let tail = text
            for (let at = tail.data.indexOf(query); at >= 0; at = tail.data.indexOf(query)) {
                const hit = tail.splitText(at)
                tail = hit.splitText(query.length)
                const mark = document.createElement('mark')
                hit.replaceWith(mark)
                mark.append(hit)
                this.matches.push(mark)
                if (this.matches.length === 500) { break }
            }
            if (this.matches.length === 500) { break }
        }
        if (scroll) { this.next(0) }
    }

    advance (event: KeyboardEvent): void {
        if (!event.isComposing) { this.next(event.shiftKey ? -1 : 1) }
    }

    next (step: number): void {
        const n = this.matches.length
        if (!n) { return }
        this.matches[this.cursor].classList.remove('current')
        this.cursor = (this.cursor + step + n) % n
        this.matches[this.cursor].classList.add('current')
        this.matches[this.cursor].scrollIntoView({ block: 'center' })
    }
}
