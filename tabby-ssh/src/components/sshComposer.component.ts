import { Component, ElementRef, OnDestroy, ViewChild } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { ConfigService, HotkeysService, PlatformService } from 'tabby-core'
import { randomBytes } from 'crypto'
import { renderMarkdown } from '../session/filePreview'
import { composeInput } from '../session/workbench'
import type { DraftSet } from '../session/drafts'
import type { SSHTabComponent } from './sshTab.component'

@Component({
    selector: 'ssh-composer',
    template: `
        <div class="modal-header">
            <h4 class="modal-title">多行输入</h4>
            <button class="btn btn-link" (click)="modal.dismiss()" aria-label="关闭">×</button>
        </div>
        <div class="modal-body">
            <div class="text-break mb-2">目标：{{target}} · {{destination || '正在确认终端…'}}</div>
            <div *ngIf="page as drafts" class="d-flex flex-wrap gap-2 mb-2">
                <button class="btn btn-sm btn-secondary" *ngFor="let slot of drafts.slots; index as i"
                    [disabled]="busy || composing" [class.active]="drafts.active === i" (click)="switchSlot(i)">草稿 {{i+1}}{{slot ? ' ●' : ''}}</button>
                <button class="btn btn-sm btn-link" (click)="drafts.remember(text)" [disabled]="!text || busy">留存版本</button>
                <select #rev class="form-select form-select-sm w-auto" [disabled]="busy || composing || !drafts.versions.length" aria-label="还原版本"
                    (change)="restore(drafts.versions[+rev.value]); rev.selectedIndex = 0">
                    <option value="" disabled selected>历史版本</option>
                    <option *ngFor="let v of drafts.versions; index as i" [value]="i">{{i+1}} · {{v.slice(0,24)}}</option>
                </select>
                <button class="btn btn-sm btn-link" (click)="clearVersions()" [disabled]="busy || composing || !drafts.versions.length">清除历史</button>
                <ng-container *ngIf="canStore">
                    <button class="btn btn-sm btn-link" (click)="file(true)" [disabled]="busy || composing || !text">加密另存</button>
                    <button class="btn btn-sm btn-link" (click)="file(false)" [disabled]="busy || composing">打开加密草稿</button>
                </ng-container>
            </div>
            <div class="d-flex flex-wrap gap-2 mb-2">
                <select class="form-select flex-fill w-auto" aria-label="插入备忘录" #memo (change)="insert(memo.value); memo.selectedIndex = 0" [disabled]="preview || busy || !page">
                    <option value="">插入备忘录（仅文本）</option>
                    <option *ngFor="let item of memos" [value]="item.value">{{item.title}}</option>
                </select>
                <button class="btn btn-secondary" (click)="togglePreview()">{{preview ? '继续编辑' : '预览 Markdown'}}</button>
            </div>
            <div class="d-flex flex-wrap gap-2 mb-2" *ngIf="project.length && !preview">
                <ng-container *ngFor="let memo of project; index as i">
                    <button *ngIf="memo" class="btn btn-sm btn-secondary" (click)="insert(memo.value)" [disabled]="busy">Alt+{{i+1}} · {{memo.title}}</button>
                </ng-container>
            </div>
            <details class="mb-2" *ngIf="tab.basket as basket">
                <summary>上下文 · {{basket.clips.length}} 项 / {{basket.length}} 字符（只保存在此连接）</summary>
                <div style="max-height:20vh;overflow:auto">
                    <div class="d-flex align-items-center gap-2" *ngFor="let c of basket.clips; let i=index">
                        <input type="checkbox" [(ngModel)]="c.picked" [attr.aria-label]="c.label">
                        <small class="text-truncate flex-fill" [title]="c.text.slice(0,500)">{{c.label}} · {{c.text.length}}</small>
                        <button class="btn btn-sm btn-link" (click)="basket.remove(i)">移除</button>
                    </div>
                </div>
                <button class="btn btn-sm btn-link" (mousedown)="$event.preventDefault()" (click)="tab.addSelection()">添加终端选区</button>
                <button class="btn btn-sm btn-link" (click)="useBasket(true)">复制路径</button>
                <button class="btn btn-sm btn-primary" (click)="useBasket(false)" [disabled]="busy || preview || !page">插入勾选项</button>
                <button class="btn btn-sm btn-link" (click)="basket.clips = []">清空</button>
            </details>
            <textarea #editor ngbAutofocus class="form-control font-monospace" rows="12" maxlength="65536" (keydown)="shortcut($event)"
                spellcheck="false" aria-label="当前标签草稿" [hidden]="preview" [(ngModel)]="text" [readOnly]="busy || !page"
                (compositionstart)="composing = true" (compositionend)="composing = false"
                (dragover)="$event.preventDefault()" (drop)="drop($event)" (paste)="paste($event)"
                placeholder="输入或粘贴内容。拖入单个文件或粘贴图片，确认上传后插入临时路径。"></textarea>
            <article *ngIf="preview" class="markdown-document" style="max-height:42vh;overflow:auto" [innerHTML]="html"></article>
            <small>默认仅存于此标签内存，关闭标签即清除；加密文件限原系统账号和同一 SSH 主机、账号打开。仅插入不附加回车。</small>
            <div class="text-warning text-break mt-2" role="alert" *ngIf="error">{{error}}</div>
        </div>
        <div class="modal-footer">
            <button class="btn btn-link" (click)="copy()">复制</button>
            <button class="btn btn-secondary" (click)="modal.close()" [disabled]="busy">保存草稿</button>
            <button class="btn btn-primary" (click)="send(false)" [disabled]="busy || composing || !identity">仅插入</button>
            <button class="btn btn-outline-warning" (click)="send(true)" [disabled]="busy || composing || !identity">发送并执行…</button>
        </div>`,
    styleUrls: ['./sftpPreview.component.scss'],
})
export class SSHComposerComponent implements OnDestroy {
    @ViewChild('editor') editor: ElementRef<HTMLTextAreaElement>
    tab: SSHTabComponent
    text = ''
    target = ''
    destination = ''
    identity = ''
    error = ''
    html = ''
    preview = false
    composing = false
    busy = false
    initialMemo = ''
    memos: { title: string, value: string }[] = []
    project: ({ title: string, value: string }|undefined)[] = []
    page?: DraftSet
    canStore = false
    private scope = ''
    private closed = false
    private current: () => boolean
    private identify: () => Promise<string>

    constructor (public modal: NgbActiveModal, private platform: PlatformService, private keys: HotkeysService, private config: ConfigService) {}

    async ngOnInit (): Promise<void> {
        this.keys.disable()
        const tab = this.tab, session = tab.session, ssh = tab.sshSession, shell = session?.shell
        const socket = tab.tmuxSocketPath, exe = tab.tmuxExecutablePath
        const opts = tab.profile.options
        this.scope = JSON.stringify([opts.host, opts.port || 22, ssh?.authUsername, ssh?.serverFingerprint])
        this.canStore = !!(ssh?.serverFingerprint && ssh.authUsername && this.platform.draftFile)
        const initialBasket = tab.basket
        this.memos = (this.config.store.terminal.commandMemo ?? []).filter(m => m.kind === 'command')
        this.project = (tab.projectMemos ?? []).map(title => {
            const matches = this.memos.filter(m => title && m.title === title)
            return matches.length === 1 ? matches[0] : undefined
        })
        if (!this.project.some(Boolean)) { this.project = [] }
        this.target = (ssh?.authUsername || tab.profile.options.user || '?') + '@' + tab.profile.options.host + ':' + (tab.profile.options.port ?? 22)
        this.current = () => !this.closed && tab.hasFocus && tab.terminalInputEnabled && !tab.activeKIPrompt && !tab.fileLayout &&
            !!ssh?.open && !!session?.open && !!shell && session === tab.session && ssh === tab.sshSession && session.shell === shell &&
            initialBasket === tab.basket && tab.tmuxSocketPath === socket && tab.tmuxExecutablePath === exe
        let focus = ''
        this.identify = async () => {
            if (!this.current()) { throw new Error('目标已变化或只读，请重新打开编辑器') }
            const result = await ssh!.workbench(shell!, socket, exe, 'focus')
            focus = result.focus
            const identity = JSON.stringify([focus, result.guard])
            if (!this.current() || this.identity && this.identity !== identity) { throw new Error('目标终端、窗格或前台程序已变化，未发送') }
            return identity
        }
        let key = 'unbound'
        try {
            this.identity = await this.identify()
            key = focus.startsWith('ssh:') ? 'ssh' : JSON.stringify([socket, focus])
            this.destination = focus.startsWith('ssh:') ? 'SSH' : 'tmux ' + focus.split(':').slice(1,4).join(' / ')
        } catch (e) { this.destination = '仅编辑 · 未绑定暂存区'; this.error = e.message }
        if (this.closed) { return }
        try {
            this.page = tab.drafts.page(JSON.stringify([this.scope, key]))
            this.text = this.page.slots[this.page.active]
            if (this.initialMemo) {
                const matches = this.memos.filter(m => m.title === this.initialMemo)
                if (matches.length === 1 && typeof matches[0].value === 'string') {
                    const next = [this.text, matches[0].value].filter(Boolean).join('\n')
                    if (next.length > 65536) { this.error = '超出草稿长度，未插入' }
                    else { this.text = next }
                }
                else { this.error = '备忘录已删除或重名，未插入' }
            }
        } catch (e) { this.error = e.message; this.identity = '' }
    }

    ngOnDestroy (): void {
        this.closed = true
        this.keys.enable()
        this.page?.save(this.text)
    }

    switchSlot (index: number): void {
        if (this.busy || this.composing || !this.page || index === this.page.active) { return }
        this.page.save(this.text)
        this.page.active = index
        this.text = this.page.slots[index]
        this.preview = false
    }

    restore (value: string): void {
        if (!value || this.busy || this.composing || !this.page || value.length > 65536) { return }
        this.page.remember(this.text)
        this.text = value
        this.preview = false
    }

    clearVersions (): void {
        if (this.busy || this.composing || !this.page) { return }
        // Commit the visible slot so closing cannot bring back the previous value.
        this.page.save(this.text)
        this.page.versions = []
    }

    async file (save: boolean): Promise<void> {
        if (!this.canStore || this.busy || !this.page || !this.platform.draftFile) { return }
        this.busy = true
        this.error = ''
        try {
            const value = await this.platform.draftFile(this.scope, save ? this.text : undefined)
            if (value !== null && !save && !this.closed) {
                if (!this.current()) { throw new Error('连接已变化，请重新打开草稿') }
                this.busy = false
                this.restore(value)
            }
        } catch (e) { this.error = e.message } finally { this.busy = false }
    }

    copy (): void { this.platform.setClipboard({ text: this.text }) }

    togglePreview (): void {
        if (!this.preview) { this.html = renderMarkdown(this.text) }
        this.preview = !this.preview
    }

    shortcut (event: KeyboardEvent): void {
        if (this.composing || event.isComposing || event.keyCode === 229 || !event.altKey || event.ctrlKey ||
            event.metaKey || event.shiftKey || !/^Digit[123]$/.test(event.code)) { return }
        const memo = this.project[Number(event.code.slice(-1)) - 1]
        if (!memo || this.busy || this.preview) { return }
        event.preventDefault()
        event.stopPropagation()
        if (!event.repeat) { this.insert(memo.value) }
    }

    useBasket (pathsOnly: boolean): void {
        const text = this.tab.basket.format(pathsOnly)
        if (!text) { this.error = '没有勾选可用内容'; return }
        if (pathsOnly) { this.platform.setClipboard({ text }); return }
        if (text.length + this.text.length + 2 > 65536) { this.error = '超出草稿长度，请减少选择'; return }
        this.insert((this.text ? '\n' : '') + text + '\n')
    }

    insert (value: string): void {
        if (!this.page || !value || this.closed || this.text.length + value.length > 65536) { return }
        const el = this.editor.nativeElement
        el.setRangeText(value, el.selectionStart, el.selectionEnd, 'end')
        this.text = el.value
        el.focus()
    }

    drop (e: DragEvent): void {
        e.preventDefault()
        e.stopPropagation()
        const files = e.dataTransfer?.files
        if (files?.length === 1) { void this.upload(files[0]) } else { this.error = '请拖入单个文件' }
    }

    paste (e: ClipboardEvent): void {
        if (e.clipboardData?.getData('text/plain')) { return }
        const file = e.clipboardData?.files[0]
        if (file?.type.startsWith('image/')) { e.preventDefault(); void this.upload(file) }
    }

    private async upload (file: File): Promise<void> {
        if (this.busy || !this.identity) { return }
        if (!file.size || file.size > 16 * 1024 * 1024) { this.error = '附件应为 1 字节至 16 MiB 的普通文件'; return }
        this.busy = true
        this.error = ''
        try {
            const path = '/tmp/tabby-draft-' + randomBytes(16).toString('hex') + (/\.[a-z0-9]{1,12}$/i.exec(file.name)?.[0] ?? '')
            if (this.text.length + path.length > 65536) { throw new Error('草稿过长，无法插入附件路径') }
            const answer = await this.platform.showMessageBox({ type: 'warning', message: '上传附件至 ' + this.target + '？',
                detail: file.name + ' → ' + path + '（远端临时文件需自行清理）', buttons: ['取消', '上传'], defaultId: 0, cancelId: 0 })
            if (answer.response !== 1) { return }
            const data = new Uint8Array(await file.arrayBuffer())
            await this.identify()
            const sftp = await this.tab.sshSession!.openSFTP()
            if (!this.current()) { return }
            await sftp.uploadBuffer(path, data)
            if (!this.closed && this.current()) {
                this.insert(path)
                this.tab.basket.add(file.name,path,path)
            }
        } catch (e) { this.error = e.message } finally { this.busy = false }
    }

    async send (execute: boolean): Promise<void> {
        if (this.busy || this.composing || !this.identity) { return }
        this.busy = true
        this.error = ''
        try {
            const text = this.text
            if (execute && (await this.platform.showMessageBox({ type: 'warning', message: '发送并附加回车？',
                detail: this.target + ' · ' + this.destination + '\n' + text.slice(0, 800), buttons: ['取消', '发送并执行'], defaultId: 0, cancelId: 0 })).response !== 1) { return }
            await this.identify()
            if (!document.hasFocus() || !this.current() || text !== this.text) { throw new Error('焦点或草稿已变化，未发送') }
            const bracketed = this.config.store.terminal.bracketedPaste && this.tab.frontend?.supportsBracketedPaste()
            this.tab.sendInput(composeInput(text, execute, !!bracketed))
            this.page?.remember(text)
            this.text = ''
            this.modal.close()
        } catch (e) { this.error = e.message } finally { this.busy = false }
    }
}
