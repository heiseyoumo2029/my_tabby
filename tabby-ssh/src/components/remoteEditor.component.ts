import { Component, ElementRef, HostListener, ViewChild } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { HotkeysService, PlatformService } from 'tabby-core'
import type { EditorView } from '@codemirror/view'
import type { AuthenticatedSSHClient } from 'russh'
import { mergeText, MergePlan, resolveMerge } from '../session/mergeText'
import { editableText, remoteFile } from '../session/remoteFiles'
import { renderMarkdown } from '../session/filePreview'
import type { SFTPFile } from '../session/sftp'

interface Document {
    path: string
    text: string
    original: string
    digest: string
    token: string
    eol: string
    bom: boolean
    line: number
}

@Component({
    selector: 'ssh-remote-editor',
    templateUrl: './remoteEditor.component.pug',
    styleUrls: ['./sftpPreview.component.scss'],
    styles: [`
        :host ::ng-deep .cm-editor { height: 53vh; color: #1d2837; background: #fafafc; font-size: 14px; }
        :host ::ng-deep .cm-scroller, .comparison { user-select:text; }
        .editor-wrap { display:flex; gap:.6rem; }
        .editor-wrap > * { flex:1; min-width:0; max-height:53vh; overflow:auto; }
        .comparison { max-height:30vh; overflow:auto; white-space:pre-wrap; }
        .merge { max-height:38vh; overflow:auto; }
        :host ::ng-deep .compact .cm-editor, .editor-wrap.compact > * { height:26vh; }
        .versions { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:.4rem; }
        .versions pre { max-height:20vh; overflow:auto; white-space:pre-wrap; user-select:text; }
        .added { background:#38995840; } .removed { background:#ce555540; }
    `],
})
export class RemoteEditorComponent {
    @ViewChild('host', { static: true }) host: ElementRef<HTMLElement>
    ssh: AuthenticatedSSHClient
    available: SFTPFile[] = []
    path: string
    live: () => boolean
    documents: Document[] = []
    current?: Document
    message = ''
    error = ''
    preview = false
    html = ''
    backup = true
    busy = false
    line = 1
    initialLine = 1
    merge?: { plan: MergePlan, remote: Document, local: string }
    diff?: { value: string, added?: boolean, removed?: boolean }[]
    private view?: EditorView
    private destroyed = false
    private timer?: ReturnType<typeof setTimeout>

    constructor (public modal: NgbActiveModal, private keys: HotkeysService, private platform: PlatformService) {}

    ngOnInit (): void { this.keys.disable(); void this.open(this.path) }
    ngOnDestroy (): void {
        this.destroyed = true
        this.keys.enable()
        this.view?.destroy()
        clearTimeout(this.timer)
    }

    async open (path: string, reload = false): Promise<void> {
        if (this.busy || !path) { return }
        this.busy = true
        this.error = this.message = ''
        try {
            if (!this.live()) { throw new Error('原 SSH 连接已变化') }
            let doc = this.documents.find(d => d.path === path)
            if (!doc || reload) {
                if (!doc && this.documents.length >= 8) { throw new Error('最多打开 8 个文件') }
                if (reload && doc && doc.text !== doc.original && !await this.confirm('放弃当前文件的未保存修改并重读？', path)) { return }
                const result = await remoteFile(this.ssh, { op: 'read', path })
                if (this.destroyed || !this.live()) { return }
                const decoded = editableText(result.data)
                const read = { ...decoded, path, digest: result.digest, token: result.token, original: decoded.text, line: doc?.line ?? (path === this.path ? this.initialLine : 1) }
                if (doc) { Object.assign(doc, read) } else { doc = read; this.documents.push(read) }
            }
            this.mount(doc)
        } catch (e) { this.error = e.message } finally { this.busy = false }
    }

    private mount (doc: Document): void {
        const { EditorView, basicSetup } = require('codemirror') as typeof import('codemirror')
        const ext = doc.path.split('.').pop()?.toLowerCase()
        const language = ext === 'md' || ext === 'markdown' ? require('@codemirror/lang-markdown').markdown() :
            ext === 'py' ? require('@codemirror/lang-python').python() :
                ext === 'json' ? require('@codemirror/lang-json').json() :
                    ext === 'yaml' || ext === 'yml' ? require('@codemirror/lang-yaml').yaml() :
                        /^(tsx?|jsx?|mjs|cjs)$/.test(ext || '') ? require('@codemirror/lang-javascript').javascript({
                            typescript: ext?.startsWith('ts'), jsx: ext?.endsWith('x'),
                        }) : []
        this.view?.destroy()
        this.merge = undefined
        this.current = doc
        this.preview = false
        this.diff = undefined
        this.view = new EditorView({ doc: doc.text, parent: this.host.nativeElement, extensions: [
            basicSetup, language, EditorView.updateListener.of(update => {
                if (update.selectionSet) { doc.line = update.state.doc.lineAt(update.state.selection.main.head).number }
                if (update.docChanged) {
                    doc.text = update.state.doc.toString()
                    this.merge = undefined
                    this.diff = undefined
                    this.message = ''
                    if (this.preview) {
                        clearTimeout(this.timer)
                        this.timer = setTimeout(() => this.render(), 300)
                    }
                }
            }),
        ] })
        this.line = doc.line
        this.go()
    }

    render (): void {
        try {
            const text = this.current?.text || ''
            if (text.length > 524288) { throw new Error('超出 Markdown 预览上限') }
            this.html = this.preview ? renderMarkdown(text) : ''
        } catch (e) { this.preview = false; this.error = e.message }
    }

    go (): void {
        if (!this.view || !Number.isInteger(this.line)) { return }
        if (this.line < 1 || this.line > this.view.state.doc.lines) {
            this.message = '目标行超出文件范围，当前共 ' + this.view.state.doc.lines + ' 行'
            return
        }
        const line = this.view.state.doc.line(this.line)
        this.view.dispatch({ selection: { anchor: line.from }, scrollIntoView: true })
        this.view.focus()
    }

    @HostListener('keydown', ['$event'])
    shortcut (event: KeyboardEvent): void {
        if ((event.ctrlKey || event.metaKey) && event.code === 'KeyS' && !event.isComposing) {
            event.preventDefault()
            event.stopPropagation()
            if (!event.repeat) { void this.save() }
        }
    }

    private async confirm (message: string, detail: string): Promise<boolean> {
        return (await this.platform.showMessageBox({ type: 'warning', message, detail, buttons: ['取消','确认'], defaultId: 0, cancelId: 0 })).response === 1
    }

    async compareRemote (): Promise<void> {
        const doc = this.current
        if (this.busy || !doc || !this.live()) { return }
        const local = doc.text
        this.busy = true
        this.diff = this.merge = undefined
        this.message = this.error = ''
        try {
            const result = await remoteFile(this.ssh, {op:'read',path:doc.path})
            if (this.destroyed || !this.live() || this.current !== doc || local !== doc.text) { throw new Error('连接或内容已变化，请重新比较') }
            const decoded = editableText(result.data)
            if (doc.token === result.token && doc.digest === result.digest) { this.message = '远端版本未变'; return }
            const remote = { ...doc, ...decoded, original:decoded.text, token:result.token, digest:result.digest }
            this.merge = { plan:mergeText(doc.original,local,remote.text), remote, local }
        } catch (e) { this.error = e.message } finally { this.busy = false }
    }

    applyMerge (): void {
        const doc = this.current, merge = this.merge, view = this.view
        if (!doc || !view || !merge || this.busy) { return }
        try {
            if (!this.live() || doc.text !== merge.local || doc.path !== merge.remote.path) { throw new Error('文件或连接已变化') }
            const text = resolveMerge(merge.plan)
            if (Buffer.byteLength(text) > 524288) { throw new Error('合并结果超过 512 KiB') }
            view.dispatch({changes:{from:0,to:view.state.doc.length,insert:text}})
            Object.assign(doc, merge.remote, {text})
            this.merge = this.diff = undefined
            this.error = ''
            this.message = text === doc.original ? '与远端一致，无需再保存。' : '已合入编辑区，未写入远端。可撤销，检查后再保存。'
        } catch (e) { this.error = e.message }
    }

    async save (): Promise<void> {
        const doc = this.current
        if (!doc || this.busy || this.merge || doc.text === doc.original) { return }
        const text = doc.text
        this.error = this.message = ''
        this.busy = true
        try {
            const data = Buffer.from((doc.bom ? '\ufeff' : '') + text.replace(/\n/g,doc.eol))
            if (data.length > 524288 || data.includes(0)) { throw new Error('保存上限 512 KiB，不能含 NUL') }
            if (!this.diff) {
                // Resolve jsdiff's public line subpath, not a mixed ESM/CJS barrel.
                const { diffLines } = require('diff/lib/diff/line.js') as typeof import('diff')
                const changes = diffLines(doc.original, text, { timeout: 250, maxEditLength: 1500 })
                this.diff = changes && changes.length <= 3000 ? changes :
                    [{ value:doc.original, removed:true }, { value:text, added:true }]
                this.message = '请检查下方差异，再次按保存确认写入'
                return
            }
            const backup = this.backup
            if (!await this.confirm('保存远端文件？', doc.path + (backup ? '\n保留同目录备份' : '\n不创建备份'))) { return }
            if (!this.live() || this.destroyed || this.current !== doc || doc.text !== text) { throw new Error('连接或内容已变化，未写入') }
            const result = await remoteFile(this.ssh, { op: 'save', path: doc.path, data: data.toString('base64'),
                digest: doc.digest, token: doc.token, backup })
            doc.digest = result.digest
            doc.token = result.token
            doc.original = text
            this.diff = undefined
            this.message = result.backup ? '已保存，备份：' + result.backup : '已保存'
            if (doc.text !== text) { this.message += ' · 保存期间的新修改仍未保存' }
        } catch (e) {
            this.error = e.message
            this.diff = undefined
            if (/修改|冲突/.test(this.error)) { this.message = '本地修改仍在。点「三方合并」读取最新版本。' }
        } finally { this.busy = false }
    }

    async close (doc?: Document): Promise<void> {
        if (this.busy) { return }
        const dirty = (doc ? [doc] : this.documents).filter(d => d.text !== d.original)
        if (dirty.length) {
            this.busy = true
            const before = this.current?.text
            try {
                if (!await this.confirm('放弃未保存修改？', dirty.map(d => d.path).join('\n'))) { return }
                if (this.destroyed || this.current?.text !== before) { this.error = '编辑内容已变化，请重新确认'; return }
            } finally { this.busy = false }
        }
        if (!doc || this.documents.length === 1) { this.modal.close(); return }
        this.documents = this.documents.filter(d => d !== doc)
        if (doc === this.current) { this.mount(this.documents[0]) }
    }
}
