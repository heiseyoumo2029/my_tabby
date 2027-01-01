import { Component, ElementRef, ViewChild } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { HotkeysService, PlatformService } from 'tabby-core'
import type { SSHTabComponent } from './sshTab.component'

@Component({
    selector: 'ssh-pane-reader',
    template: `
        <div class="modal-header">
            <h4 class="modal-title text-break">tmux 历史 · {{tab.profile.name}} · {{target}}</h4>
            <button class="btn btn-link" (click)="modal.dismiss()" aria-label="关闭">×</button>
        </div>
        <div class="modal-body">
            <div class="d-flex flex-wrap gap-2 align-items-center">
                <select class="form-select w-auto" aria-label="捕获范围" [(ngModel)]="range" [disabled]="busy">
                    <option value="screen">当前屏幕</option>
                    <option *ngFor="let n of [100,500,2000]" [value]="'1:'+n">最近 {{n}} 行</option>
                    <option value="custom">自定义范围</option>
                </select>
                <ng-container *ngIf="range === 'custom'">
                    倒数第 <input class="form-control w-auto" aria-label="最近一行" type="number" min="1" max="20000" [(ngModel)]="first">
                    至 <input class="form-control w-auto" aria-label="最远一行" type="number" min="1" max="20000" [(ngModel)]="last"> 行
                </ng-container>
                <button class="btn btn-primary" (click)="read()" [disabled]="busy || !target">{{busy ? '读取中…' : '读取'}}</button>
            </div>
            <small>只读取指定窗格已保留的内容，最多 20000 行 / 8 MiB。末行计为 1，包含空行。内容可能含敏感信息。</small>
            <div class="input-group my-2">
                <input type="search" class="form-control" aria-label="查找" placeholder="查找，Enter 下一个" [(ngModel)]="query" (keydown.enter)="find($event)">
                <button class="btn btn-secondary" (click)="find()">下一个</button>
            </div>
            <textarea #output class="form-control font-monospace" style="height:45vh;user-select:text" wrap="off" readonly
                aria-label="捕获的纯文本" [value]="text" spellcheck="false"></textarea>
            <div class="mt-2 text-break" role="status">{{message}}</div>
        </div>
        <div class="modal-footer">
            <button class="btn btn-secondary" (click)="save(false)" [disabled]="!text || busy">保存 TXT</button>
            <button class="btn btn-secondary" (click)="save(true)" [disabled]="!text || busy">保存 Markdown</button>
            <button class="btn btn-secondary" (click)="collect()" [disabled]="!text || busy">加入草稿上下文</button>
            <button class="btn btn-primary" (click)="copy()" [disabled]="!text || busy">复制选区 / 全文</button>
        </div>`,
})
export class PaneReaderComponent {
    @ViewChild('output') output: ElementRef<HTMLTextAreaElement>
    tab: SSHTabComponent
    pane = ''
    target = ''
    range = 'screen'
    first = 1
    last = 500
    busy = false
    text = ''
    query = ''
    message = ''
    private closed = false
    private fetch: (range: string) => Promise<string>

    constructor (public modal: NgbActiveModal, private keys: HotkeysService, private platform: PlatformService) {}

    async ngOnInit (): Promise<void> {
        this.keys.disable()
        this.basket = this.tab.basket
        const tab = this.tab, ssh = tab.sshSession, session = tab.session, channel = session?.shell
        const socket = tab.tmuxSocketPath, exe = tab.tmuxExecutablePath
        const live = () => !this.closed && ssh?.open && session?.open && tab.sshSession === ssh && tab.session === session &&
            session.shell === channel && socket === tab.tmuxSocketPath && exe === tab.tmuxExecutablePath
        try {
            if (!ssh || !channel || !live()) { throw new Error('SSH 已断开') }
            const id = this.pane || (await ssh.workbench(channel, socket, exe, 'status')).focus
            if (!live() || !/^\d+:\$\d+:@\d+:%\d+:\d+$/.test(id)) { throw new Error('当前标签未绑定 tmux 窗格') }
            this.target = id.split(':').slice(1,4).join(' / ')
            this.fetch = async range => {
                if (!live()) { throw new Error('SSH 连接已变化') }
                const snapshot = await ssh.workbench(channel, socket, exe, 'capture', id, range)
                if (!live() || snapshot.focus !== id || typeof snapshot.captured !== 'string') { throw new Error('目标已变化，请重新打开') }
                const data = Buffer.from(snapshot.captured, 'base64')
                if (data.length > 8388608) { throw new Error('超出 8 MiB') }
                return data.toString('utf8')
            }
            await this.read()
        } catch (e) { this.message = e.message }
    }

    ngOnDestroy (): void { this.closed = true; this.text = ''; this.keys.enable() }

    async read (): Promise<void> {
        if (this.busy || !this.fetch) { return }
        this.busy = true
        this.text = this.message = ''
        try {
            const value = await this.fetch(this.range === 'custom' ? this.first + ':' + this.last : this.range)
            if (!this.closed) { this.text = value; this.message = value.length + ' 字符' }
        } catch (e) { this.message = e.message } finally { this.busy = false }
    }

    find (event?: KeyboardEvent): void {
        if (event?.isComposing || !this.query) { return }
        const out = this.output.nativeElement
        const pos = out.value.indexOf(this.query, out.selectionEnd)
        const index = pos < 0 ? out.value.indexOf(this.query) : pos
        if (index < 0) { this.message = '未找到'; return }
        this.message = ''
        out.focus()
        out.setSelectionRange(index, index + this.query.length)
        out.scrollTop = (out.value.slice(0, index).split('\n').length - 1) * parseFloat(getComputedStyle(out).lineHeight)
    }

    private basket: SSHTabComponent['basket']
    collect (): void {
        if (this.basket !== this.tab.basket) { this.message = '连接已变化'; return }
        const el = this.output.nativeElement
        try {
            this.basket.add('tmux ' + this.target, el.value.slice(el.selectionStart, el.selectionEnd) || this.text)
            this.message = '已加入草稿上下文'
        } catch (e) { this.message = e.message }
    }

    copy (): void {
        const el = this.output.nativeElement
        const text = el.value.slice(el.selectionStart, el.selectionEnd) || this.text
        this.platform.setClipboard({ text })
        this.message = '已复制 ' + text.length + ' 字符'
    }

    async save (markdown: boolean): Promise<void> {
        if (this.busy) { return }
        this.busy = true
        try {
            const bytes = Buffer.from(markdown ? '    ' + this.text.replace(/\n/g, '\n    ') : this.text)
            const file = await this.platform.startDownload(markdown ? 'tmux.md' : 'tmux.txt', 0o600, bytes.length)
            if (!file) { return }
            try { await file.write(bytes) } catch (e) { file.cancel(); throw e }
            file.close()
        } catch (e) { this.message = e.message } finally { this.busy = false }
    }
}
