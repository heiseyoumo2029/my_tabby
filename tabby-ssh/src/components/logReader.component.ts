import { Component, ElementRef, ViewChild } from '@angular/core'
import { FileRef, logReference, resolveFileRef } from '../session/pathLinks'
import { posix } from 'path'
import { RemoteEditorComponent } from './remoteEditor.component'
import { NgbActiveModal, NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { HotkeysService, PlatformService } from 'tabby-core'
import type { AuthenticatedSSHClient } from 'russh'
import { remoteFile } from '../session/remoteFiles'

@Component({
    selector: 'ssh-log-reader',
    template: `
        <div class="modal-header">
            <h4 class="modal-title text-break">日志 · {{path}}</h4>
            <button class="btn btn-link" (click)="modal.close()" aria-label="关闭">×</button>
        </div>
        <div class="modal-body">
            <div class="d-flex flex-wrap gap-2 mb-2 align-items-center">
                <button class="btn btn-secondary" [disabled]="busy || !start" (click)="load('older')">上一段</button>
                <button class="btn btn-secondary" [disabled]="busy || end >= size" (click)="load('newer')">下一段</button>
                <button class="btn btn-secondary" [disabled]="busy" (click)="load('tail')">文件尾</button>
                <button class="btn btn-primary" [disabled]="busy" (click)="toggle()">{{watch ? '暂停' : '实时跟随'}}</button>
                <button class="btn btn-secondary" (click)="clear()" [disabled]="busy">清屏</button>
                <button class="btn btn-secondary" (click)="copy()">复制选区 / 当前结果</button>
                <small>{{start}}–{{end}} / {{size}} 字节</small>
            </div>
            <input class="form-control mb-2" type="search" aria-label="过滤日志" placeholder="筛选已加载内容，多关键词用空格分隔，匹配任意一个"
                maxlength="100" [(ngModel)]="filter" (ngModelChange)="render()">
            <input class="form-control mb-2" aria-label="相对路径根目录" placeholder="相对路径根目录，默认日志所在目录" [(ngModel)]="base">
            <small role="status">{{message}} {{lines.length}} 行 · 滚轮上翻暂停跟随，到顶时读取上一段</small>
            <div #viewport class="log font-monospace" (wheel)="scroll($event)">
                <div *ngFor="let line of lines" [class]="line.color">{{line.text}}<button *ngIf="line.ref as ref" class="btn btn-sm btn-link" (click)="locate(ref)">编辑 {{ref.path}}:{{ref.line}}</button></div>
            </div>
        </div>`,
    styles: [`
        .log { height:55vh; overflow:auto; background:#18212c; color:#ebeef4; padding:.6rem; user-select:text; white-space:pre-wrap; overflow-wrap:anywhere; }
        .log > div { min-height:1.4em; }
        .err { color:#ff9e98; } .warn { color:#ffcf76; } .info { color:#88d9ff; }
    `],
})
export class LogReaderComponent {
    @ViewChild('viewport') viewport: ElementRef<HTMLElement>
    ssh: AuthenticatedSSHClient
    path: string
    live: () => boolean
    watch = false
    busy = false
    message = ''
    filter = ''
    start = 0
    end = 0
    size = 0
    base = ''
    lines: { text: string, color: string, ref: FileRef|null }[] = []
    private data = Buffer.alloc(0)
    private id = ''
    private mtime = ''
    private timer?: ReturnType<typeof setTimeout>
    private stopped = false
    constructor (public modal: NgbActiveModal, private keys: HotkeysService, private platform: PlatformService, private dialogs: NgbModal) {}

    locate (ref: FileRef): void {
        if (!this.live() || this.stopped) { return }
        this.watch = false
        clearTimeout(this.timer)
        try {
            const path = resolveFileRef(ref, this.base || posix.dirname(this.path))
            const editor = this.dialogs.open(RemoteEditorComponent, { size:'xl', backdrop:'static', keyboard:false })
            Object.assign(editor.componentInstance, {path, initialLine:ref.line, ssh:this.ssh, live:() => !this.stopped && this.live()})
        } catch (e) { this.message = e.message }
    }
    ngOnInit (): void { this.base = posix.dirname(this.path); this.keys.disable(); void this.load('tail') }
    ngOnDestroy (): void { this.stopped = true; this.keys.enable(); clearTimeout(this.timer) }

    async load (direction: 'older'|'newer'|'tail'|'poll'): Promise<void> {
        if (this.busy || this.stopped) { return }
        this.busy = true
        if (direction !== 'poll') { this.watch = false }
        clearTimeout(this.timer)
        try {
            if (!this.live()) { throw new Error('连接已变化') }
            if (document.hidden && direction === 'poll') { return }
            const read = (offset: number, limit = 65536) => remoteFile(this.ssh, { op: 'log', path: this.path, offset, limit })
            const older = direction === 'older'
            let result = await (direction === 'tail' ? read(-1) : older ? read(Math.max(0,this.start - 65536),this.start) : read(this.end))
            if (this.stopped || !this.live()) { return }
            let reset = direction === 'tail'
            const rotated = this.id && (this.id !== result.id || result.size < this.size ||
                result.size === this.size && this.mtime !== result.mtime)
            if (!reset && rotated) {
                result = await read(-1)
                reset = true
            }
            if (this.stopped || !this.live()) { return }
            this.id = result.id
            this.mtime = result.mtime
            this.size = result.size
            const data = Buffer.from(result.data,'base64')
            if (data.includes(0)) { throw new Error('不是文本日志') }
            if (!reset && !data.length) { return }
            const limit = 262144
            if (reset) {
                this.data = data
                this.start = result.offset
            } else if (older) {
                this.start = result.offset
                this.data = Buffer.concat([data,this.data]).subarray(0,limit)
            } else {
                this.data = Buffer.concat([this.data,data]).subarray(-limit)
                this.start = result.offset + data.length - this.data.length
            }
            this.end = this.start + this.data.length
            this.message = rotated ? '日志已轮转或截断，已重读尾部。' : ''
            this.render(older && !reset)
            requestAnimationFrame(() => {
                if (this.stopped) { return }
                const list = this.viewport.nativeElement
                list.scrollTop = older && !reset ? 0 : list.scrollHeight
            })
        } catch (e) { this.message = e.message; this.watch = false } finally {
            this.busy = false
            if (!this.stopped && this.watch) { this.timer = setTimeout(() => { void this.load('poll') }, 2000) }
        }
    }

    clear (): void { this.start = this.end; this.data = Buffer.alloc(0); this.render() }
    toggle (): void {
        this.watch = !this.watch
        clearTimeout(this.timer)
        if (this.watch) { void this.load('poll') }
    }
    scroll (event: WheelEvent): void {
        if (event.deltaY >= 0) { return }
        this.watch = false
        clearTimeout(this.timer)
        if (this.viewport.nativeElement.scrollTop === 0 && this.start > 0) { void this.load('older') }
    }
    render (older = false): void {
        const terms = this.filter.toLowerCase().split(/\s+/).filter(Boolean).slice(0,12)
        let rows = this.data.length ? this.data.toString('utf8').split(/\r?\n/) : []
        if (terms.length) { rows = rows.filter(row => terms.some(t => row.toLowerCase().includes(t))) }
        const shown = older ? rows.slice(0,3000) : rows.slice(-3000)
        if (shown.length < rows.length) { this.message = '当前仅展示 3000 行，可缩小筛选范围。' }
        this.lines = shown.map(text => ({ text, ref:logReference(text), color: /\b(error|fatal)\b/i.test(text) ? 'err' :
            /\bwarn(ing)?\b/i.test(text) ? 'warn' : /\binfo\b/i.test(text) ? 'info' : '' }))
    }
    copy (): void {
        const selection = window.getSelection()
        const text = selection?.anchorNode && this.viewport.nativeElement.contains(selection.anchorNode) && selection.focusNode &&
            this.viewport.nativeElement.contains(selection.focusNode) ? selection.toString() : ''
        const output = text || this.lines.map(line => line.text).join('\n')
        if (output) { this.platform.setClipboard({ text: output }) }
    }
}
