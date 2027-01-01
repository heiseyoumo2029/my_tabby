import type { ContextBasket } from '../session/workbench'
import * as C from 'constants'
import { RemoteEditorComponent } from './remoteEditor.component'
import { LogReaderComponent } from './logReader.component'
import { posix as path } from 'path'
import { Component, Input, Output, EventEmitter, Inject, Optional, ElementRef, HostListener } from '@angular/core'
import { ConfigService, FileTransfer, FileUpload, FileDownload, DirectoryUpload, DirectoryDownload, MenuItemOptions, NotificationsService, PlatformService, TranslateService } from 'tabby-core'
import { SFTPSession, SFTPFile } from '../session/sftp'
import type { WorkspaceLayout } from './workspaceDivider.component'
import { previewType, relativeDocument } from '../session/filePreview'
import { SSHSession } from '../session/ssh'
import { SSHShellSession } from '../session/shell'
import { SFTPSortDirection, SFTPSortField, sortSFTPFiles } from '../session/sftpSort'
import { SFTPContextMenuItemProvider } from '../api'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { SFTPCreateDirectoryModalComponent } from './sftpCreateDirectoryModal.component'

export interface PanelLocation {
    path: string
    file: SFTPFile|null
    line?: number
    pinned?: boolean
}

interface PathSegment {
    name: string
    path: string
}

class FolderFileDownload extends FileDownload {
    constructor (private target: FileDownload, private folder: DirectoryDownload) { super() }
    getName (): string { return this.target.getName() }
    getSize (): number { return this.target.getSize() }
    async write (data: Uint8Array): Promise<void> {
        await this.target.write(data)
        this.folder.reportProgress(data.length)
    }
    close (): void { this.target.close() }
}

@Component({
    selector: 'sftp-panel',
    templateUrl: './sftpPanel.component.pug',
    styleUrls: ['./sftpPanel.component.scss'],
})
export class SFTPPanelComponent {
    @Input() sleeping = false
    @Input() basket?: ContextBasket
    @Input() layout: WorkspaceLayout = 'split'
    @Output() layoutChange = new EventEmitter<WorkspaceLayout>()
    preview: SFTPFile|null = null
    previewLine?: number
    documents: PanelLocation[] = []
    @Input() session: SSHSession
    @Input() shellSession: SSHShellSession|null = null
    @Input() resolveWorkingDirectory?: () => Promise<string|null>
    @Output() paneChosen = new EventEmitter<void>()
    @Output() closed = new EventEmitter<void>()
    connectionError = ''
    sftp: SFTPSession
    fileList: SFTPFile[]|null = null
    filteredFileList: SFTPFile[] = []
    visibleFiles: SFTPFile[] = []
    windowTop = 0
    windowBottom = 0
    private filterTimer?: ReturnType<typeof setTimeout>
    rowKey = (_: number, file: SFTPFile): string => file.fullPath

    updateWindow (list?: HTMLElement, reset = false): void {
        const all = this.filteredFileList
        const viewport = list ?? this.host.nativeElement.querySelector<HTMLElement>('.file-list')
        if (reset && viewport) { viewport.scrollTop = 0 }
        const height = 36
        const count = Math.max(60, Math.ceil((viewport?.clientHeight || 0) / height) + 32)
        const first = all.length <= 300 ? 0 : Math.min(Math.max(0, all.length - count),
            Math.max(0, Math.floor((viewport?.scrollTop || 0) / height) - 16))
        if (list && this.windowTop === first * height && this.visibleFiles.length >= Math.min(count, all.length)) { return }
        this.windowTop = first * height
        this.visibleFiles = all.length <= 300 ? all : all.slice(first, first + count)
        this.windowBottom = Math.max(0, all.length - first - this.visibleFiles.length) * height
    }
    @Input() path = '/'
    @Output() pathChange = new EventEmitter<string>()
    pathSegments: PathSegment[] = []
    @Input() cwdDetectionAvailable = false
    @Input() tmuxSocketPath = ''
    @Output() tmuxSocketPathChange = new EventEmitter<string>()
    @Input() tmuxExecutablePath = ''
    @Output() tmuxExecutablePathChange = new EventEmitter<string>()
    @Input() tmuxSelectedPane = ''
    @Output() tmuxSelectedPaneChange = new EventEmitter<string>()
    @Output() hidePanel = new EventEmitter<void>()
    @Input() sortField: SFTPSortField = 'name'
    @Output() sortFieldChange = new EventEmitter<SFTPSortField>()
    @Input() sortDirection: SFTPSortDirection = 'ascending'
    @Output() sortDirectionChange = new EventEmitter<SFTPSortDirection>()
    editingPath: string|null = null
    showFilter = false
    filterText = ''
    tmuxPanes: { id: string, label: string }[] = []
    @Input() recent: string[] = []
    @Output() recentChange = new EventEmitter<string[]>()
    private savingPlace = false

    constructor (
        private host: ElementRef<HTMLElement>,
        private ngbModal: NgbModal,
        private notifications: NotificationsService,
        private translate: TranslateService,
        public platform: PlatformService,
        private config: ConfigService,
        @Optional() @Inject(SFTPContextMenuItemProvider) protected contextMenuProviders: SFTPContextMenuItemProvider[],
    ) {
        this.contextMenuProviders ??= []
        this.contextMenuProviders.sort((a, b) => a.weight - b.weight)
    }

    private openedFromTerminal = false
    @Input() set quickDocument (request: { file: SFTPFile, sftp: SFTPSession, line?: number, documents?: PanelLocation[] }|null) {
        if (!request) { return }
        this.openedFromTerminal = true
        this.sftp = request.sftp
        if (request.documents) { this.documents = request.documents }
        if (request.file.isDirectory) { void this.navigate(request.file.fullPath, false); return }
        void this.showLocation({ path: path.dirname(request.file.fullPath), file: request.file, line: request.line }, null)
    }

    selectDocument (doc: PanelLocation): void { void this.showLocation(doc, null) }

    private get placeKey (): string {
        const p = this.session.profile
        return JSON.stringify([p.id, p.options.host, p.options.port || 22, this.session.authUsername || p.options.user])
    }

    places (shared: boolean): string[] {
        const entries = this.config.store.ssh.directoryBookmarks
        const key = shared ? '*' : this.placeKey
        if (!Array.isArray(entries)) { return [] }
        return entries.filter(e => e?.key === key && typeof e.path === 'string' && e.path.startsWith('/') && !e.path.includes('\0'))
            .map(e => e.path).slice(0, 64)
    }

    async togglePlace (shared: boolean, folder = this.path): Promise<void> {
        if (this.savingPlace || !folder.startsWith('/')) { return }
        const ssh = this.config.store.ssh
        const key = shared ? '*' : this.placeKey
        const before = ssh.directoryBookmarks
        const entries: { key: string, path: string }[] = Array.isArray(before) ? before : []
        const next = entries.filter(e => e?.key !== key || e.path !== folder)
        if (next.length === entries.length) {
            if (this.places(shared).length >= 64) { this.notifications.error('每组最多收藏 64 项'); return }
            next.unshift({ key, path: folder })
        }
        this.savingPlace = true
        ssh.directoryBookmarks = next
        try { await this.config.save() } catch {
            if (ssh.directoryBookmarks === next) { ssh.directoryBookmarks = before }
            this.notifications.error('收藏保存失败')
        } finally { this.savingPlace = false }
    }

    async followLink (name: string): Promise<void> {
        const current = this.preview, sftp = this.sftp
        if (!current || relativeDocument(encodeURIComponent(name)) !== name) { return }
        const full = path.resolve(path.dirname(current.fullPath), name)
        const version = ++this.navigationVersion
        try {
            const file = await sftp.stat(full)
            if (version !== this.navigationVersion || sftp !== this.sftp || current !== this.preview) { return }
            if (!file.isRegular || !previewType(file.name)) { throw new Error() }
            await this.showLocation({ path: path.dirname(full), file }, null)
        } catch {
            if (version === this.navigationVersion) { this.notifications.error('无法打开文档：' + full) }
        }
    }

    closeDocument (doc: PanelLocation): void {
        if (doc.pinned) { return }
        this.documents = this.documents.filter(d => d !== doc)
        if (doc.file?.fullPath === this.preview?.fullPath) {
            const next = this.documents[this.documents.length - 1]
            if (next) { this.selectDocument(next) } else { this.backToFiles() }
        }
    }

    ngOnInit (): void { if (!this.openedFromTerminal) { void this.connect() } }

    async connect (): Promise<void> {
        const version = ++this.navigationVersion
        this.connectionError = ''
        try {
            const [sftp, cwd] = await Promise.all([this.session.openSFTP(),
                this.resolveWorkingDirectory?.().catch(() => null)])
            if (version !== this.navigationVersion) { return }
            this.sftp = sftp
            await this.navigate(cwd ?? this.path)
        } catch (error) {
            if (version === this.navigationVersion) { this.connectionError = error.message }
        }
    }

    followMode: 'off'|'cwd'|'pane' = 'off'
    followPaused = false
    followError = ''
    private followed = ''
    private followStates = new Map<string, { path: string, cwd: string, scroll: number, selected: string }>()
    selectedFile = ''
    private followingRequest = false
    private activeDirectory = ''
    get canFollow (): boolean {
        return this.followMode !== 'off' && !this.followPaused && !this.preview && this.editingPath === null &&
            !this.showFilter && !this.followingRequest && !!this.fileList && !!this.sftp && !this.ngbModal.hasOpenModals()
    }

    setFollow (mode: 'off'|'cwd'|'pane'): void {
        if (this.followingRequest) { this.navigationVersion++ }
        this.followMode = mode
        this.followPaused = false
        this.followError = this.followed = ''
        this.followStates.clear()
        if (mode !== 'off') {
            this.tmuxSelectedPane = ''
            this.tmuxSelectedPaneChange.emit('')
        }
    }

    async followDirectory (id: string, cwd: string, valid: () => boolean): Promise<void> {
        if (!this.canFollow || !valid()) { return }
        if (!id || !cwd.startsWith('/') || /[\x00-\x1f]/.test(cwd)) {
            this.followError = '无法识别当前目录'
            return
        }
        this.followError = ''
        const switched = this.followed !== id
        if (!switched && (this.followMode === 'pane' || cwd === this.path)) { return }
        const list = this.host.nativeElement.querySelector<HTMLElement>('.file-list')
        if (this.followed) {
            this.followStates.set(this.followed, { path: this.path, cwd: this.activeDirectory,
                scroll: list?.scrollTop ?? 0, selected: this.selectedFile })
            if (this.followStates.size > 48) { this.followStates.delete(this.followStates.keys().next().value!) }
        }
        const saved = this.followStates.get(id)
        const restore = saved && (this.followMode === 'pane' || saved.cwd === cwd) ? saved : null
        const destination = restore?.path ?? cwd
        this.followingRequest = true
        const version = this.navigationVersion + 1
        const current = () => valid() && this.followMode !== 'off' && !this.followPaused && !this.preview &&
            this.editingPath === null && !this.showFilter && !this.ngbModal.hasOpenModals()
        try {
            await this.showLocation({ path: destination, file: null }, null, false, false, current)
            if (this.navigationVersion !== version || !current()) { return }
            if (this.path !== destination) { this.followPaused = true; return }
            this.followed = id
            this.activeDirectory = cwd
            this.selectedFile = restore?.selected ?? ''
            if (list) {
                requestAnimationFrame(() => {
                    if (this.navigationVersion !== version || !current()) { return }
                    list.scrollTop = restore?.scroll ?? 0
                    this.updateWindow(list)
                })
            }
        } finally { this.followingRequest = false }
    }

    private navigationVersion = 0
    private history: PanelLocation[] = []
    private cursor = -1
    private previewTrigger?: HTMLElement

    get canGoBack (): boolean { return this.cursor > 0 }
    get canGoForward (): boolean { return this.cursor + 1 < this.history.length }

    private disposedPanel = false
    ngOnDestroy (): void { this.disposedPanel = true; clearTimeout(this.filterTimer); this.navigationVersion++ }

    navigate (newPath: string, fallbackOnError = true): Promise<void> {
        return this.showLocation({ path: newPath, file: null }, null, true, fallbackOnError)
    }

    stepHistory (delta: -1|1): Promise<void> {
        const index = this.cursor + delta
        return this.history[index] ? this.showLocation(this.history[index], index) : Promise.resolve()
    }

    backToFiles (): void {
        if (!this.preview) { return }
        const previous = this.history[this.cursor - 1]
        if (previous && !previous.file && previous.path === this.path) {
            void this.stepHistory(-1)
        } else {
            void this.showLocation({ path: this.path, file: null }, null)
        }
    }

    @HostListener('keydown.escape', ['$event'])
    onPreviewEscape (event: KeyboardEvent): void {
        if (!this.preview || event.isComposing || event.keyCode === 229 || event.defaultPrevented) { return }
        event.preventDefault()
        event.stopPropagation()
        this.backToFiles()
    }

    // Keep the displayed directory and the history cursor together: neither moves
    // until a remote read succeeds and is still the most recent request.
    private async showLocation (target: PanelLocation, index: number|null, reload = false, fallbackOnError = false, automatic?: () => boolean): Promise<void> {
        if (!automatic && !target.file && target.path !== this.path && this.fileList && this.followMode === 'cwd') {
            this.followPaused = true
        }
        const version = ++this.navigationVersion
        const changedDirectory = this.path !== target.path
        if (changedDirectory || reload || !this.fileList) {
            let files: SFTPFile[]
            try {
                files = await this.sftp.readdir(target.path)
            } catch (error) {
                if (version !== this.navigationVersion || (automatic && !automatic())) { return }
                this.notifications.error(error.message)
                if (!this.fileList && fallbackOnError && target.path !== '/') {
                    await this.navigate('/', false)
                } else if (!this.fileList) { this.connectionError = error.message }
                return
            }
            if (version !== this.navigationVersion || (automatic && !automatic())) { return }
            if (changedDirectory) {
                this.selectedFile = ''
                this.clearFilter()
                this.previewTrigger = undefined
            }
            this.path = target.path
            this.recent = [target.path, ...(this.recent ?? []).filter(p => p !== target.path)].slice(0, 12)
            this.recentChange?.emit(this.recent)
            this.pathChange.next(this.path)
            this.pathSegments = []
            for (let p = this.path; p !== '/' && p !== '.' && path.dirname(p) !== p; p = path.dirname(p)) {
                this.pathSegments.unshift({ name: path.basename(p), path: p })
            }
            this.fileList = sortSFTPFiles(files, this.sortField, this.sortDirection)
            this.updateFilteredList(changedDirectory)
            this.connectionError = ''
        }

        const wasPreview = !!this.preview
        // The active list row or forward button can become hidden/disabled. Keep
        // Escape scoped to this panel, without moving focus from a different tab.
        if (target.file && this.host.nativeElement.contains(document.activeElement)) {
            this.host.nativeElement.focus({ preventScroll: true })
        }
        this.preview = target.file
        this.previewLine = target.line
        if (target.file) {
            const open = this.documents.find(d => d.file?.fullPath === target.file?.fullPath)
            if (open) {
                open.line = target.line
                open.file = target.file
            } else {
                if (this.documents.length >= 12) {
                    const oldest = this.documents.findIndex(d => !d.pinned)
                    if (oldest >= 0) { this.documents.splice(oldest, 1) }
                }
                if (this.documents.length < 12) { this.documents.push({ ...target, pinned: false }) }
            }
        }
        if (index !== null) {
            this.cursor = index
        } else {
            const current = this.history[this.cursor]
            if (!current || current.path !== target.path || current.file?.fullPath !== target.file?.fullPath || current.line !== target.line) {
                this.history.splice(this.cursor + 1)
                this.history.push({ ...target })
                if (this.history.length > 100) { this.history.shift() }
                this.cursor = this.history.length - 1
            }
        }

        if (wasPreview && !this.preview && this.host.nativeElement.contains(document.activeElement)) {
            const host = this.host.nativeElement
            host.focus({ preventScroll: true })
            const row = this.previewTrigger
            requestAnimationFrame(() => {
                if (this.navigationVersion === version && document.activeElement === host && row?.isConnected) {
                    row.focus({ preventScroll: true })
                }
            })
        }
    }

    selectSort (field: SFTPSortField, direction: SFTPSortDirection): void {
        this.sortField = field
        this.sortDirection = direction
        this.sortFieldChange.emit(field)
        this.sortDirectionChange.emit(direction)
        if (this.fileList) {
            this.fileList = sortSFTPFiles(this.fileList, field, direction)
            this.updateFilteredList()
        }
    }

    async navigateToShellDirectory (): Promise<void> {
        const version = ++this.navigationVersion
        let cwd: string|null|undefined = null
        try {
            cwd = this.resolveWorkingDirectory ? await this.resolveWorkingDirectory() : await this.shellSession?.getWorkingDirectory()
        } catch (error) {
            this.notifications.error(error.message)
            return
        }
        if (version !== this.navigationVersion) { return }
        if (!cwd) {
            this.notifications.error(this.translate.instant('Working directory is not available'))
            return
        }
        await this.navigate(cwd)
    }

    onTmuxSocketPathChange (value: string): void {
        this.tmuxSocketPath = value
        this.tmuxPanes = []
        this.tmuxSelectedPane = ''
        this.tmuxSelectedPaneChange.emit('')
        this.tmuxSocketPathChange.emit(value)
    }

    onTmuxExecutablePathChange (value: string): void {
        this.tmuxExecutablePath = value
        this.tmuxPanes = []
        this.tmuxSelectedPane = ''
        this.tmuxSelectedPaneChange.emit('')
        this.tmuxExecutablePathChange.emit(value)
    }

    async loadTmuxPanes (): Promise<void> {
        const socketPath = this.tmuxSocketPath
        const executable = this.tmuxExecutablePath
        try {
            const result = await this.session.queryTmux(undefined, socketPath, executable)
            if (socketPath !== this.tmuxSocketPath || executable !== this.tmuxExecutablePath) {
                return
            }
            this.tmuxPanes = result.split('\n').map(line => /^\s*(%[0-9]+)(?:\s+(.*?))?\s*$/.exec(line))
                .filter((match): match is RegExpExecArray => !!match)
                .map(match => ({ id: match[1], label: match[2] ? `${match[2]} (${match[1]})` : match[1] }))
            if (!this.tmuxPanes.length) {
                const detail = result.trim().slice(0, 300)
                this.notifications.error(detail
                    ? `${this.translate.instant('Unexpected tmux output')}: ${detail}`
                    : this.translate.instant('tmux returned no output; check the executable and socket paths'))
            }
        } catch (error) {
            if (socketPath !== this.tmuxSocketPath || executable !== this.tmuxExecutablePath) {
                return
            }
            this.tmuxPanes = []
            this.notifications.error(`${this.translate.instant('Could not list tmux panes')}: ${error.message}`)
        }
    }

    async navigateToTmuxPane (id: string): Promise<void> {
        // An explicit pane selection must win even if a foreground follow probe is in flight.
        this.setFollow('off')
        const version = ++this.navigationVersion
        this.tmuxSelectedPane = id
        this.tmuxSelectedPaneChange.emit(id)
        this.paneChosen.emit()
        const socketPath = this.tmuxSocketPath
        const executable = this.tmuxExecutablePath
        try {
            const cwd = (await this.session.queryTmux(id, socketPath, executable)).replace(/\n$/, '')
            if (version !== this.navigationVersion || socketPath !== this.tmuxSocketPath || executable !== this.tmuxExecutablePath) {
                return
            }
            if (!cwd.startsWith('/')) {
                throw new Error('tmux did not return an absolute path')
            }
            await this.navigate(cwd)
        } catch (error) {
            this.notifications.error(`${this.translate.instant('Could not get tmux pane directory')}: ${error.message}`)
        }
    }

    getFileType (fileExtension: string): string {
        const codeExtensions = ['js', 'ts', 'py', 'java', 'cpp', 'h', 'cs', 'html', 'css', 'rb', 'php', 'swift', 'go', 'kt', 'sh', 'json', 'cc', 'c', 'xml']
        const imageExtensions = ['jpg', 'jpeg', 'png', 'gif', 'bmp']
        const pdfExtensions = ['pdf']
        const archiveExtensions = ['zip', 'rar', 'tar', 'gz']
        const wordExtensions = ['doc', 'docx']
        const videoExtensions = ['mp4', 'avi', 'mkv', 'mov']
        const powerpointExtensions = ['ppt', 'pptx']
        const textExtensions = ['txt', 'log']
        const audioExtensions = ['mp3', 'wav', 'flac']
        const excelExtensions = ['xls', 'xlsx']

        const lowerCaseExtension = fileExtension.toLowerCase()

        if (codeExtensions.includes(lowerCaseExtension)) {
            return 'code'
        } else if (imageExtensions.includes(lowerCaseExtension)) {
            return 'image'
        } else if (pdfExtensions.includes(lowerCaseExtension)) {
            return 'pdf'
        } else if (archiveExtensions.includes(lowerCaseExtension)) {
            return 'archive'
        } else if (wordExtensions.includes(lowerCaseExtension)) {
            return 'word'
        } else if (videoExtensions.includes(lowerCaseExtension)) {
            return 'video'
        } else if (powerpointExtensions.includes(lowerCaseExtension)) {
            return 'powerpoint'
        } else if (textExtensions.includes(lowerCaseExtension)) {
            return 'text'
        } else if (audioExtensions.includes(lowerCaseExtension)) {
            return 'audio'
        } else if (excelExtensions.includes(lowerCaseExtension)) {
            return 'excel'
        } else {
            return 'unknown'
        }
    }

    getIcon (item: SFTPFile): string {
        if (item.isDirectory) {
            return 'fas fa-folder text-info'
        }
        if (item.isSymlink) {
            return 'fas fa-link text-warning'
        }
        const fileMatch = /\.([^.]+)$/.exec(item.name)
        const extension = fileMatch ? fileMatch[1] : null
        if (extension !== null) {
            const fileType = this.getFileType(extension)

            switch (fileType) {
                case 'unknown':
                    return 'fas fa-file'
                default:
                    return `fa-solid fa-file-${fileType} `
            }
        }
        return 'fas fa-file'
    }

    goUp (): void {
        this.navigate(path.dirname(this.path))
    }

    async open (item: SFTPFile, row?: HTMLElement): Promise<void> {
        const version = ++this.navigationVersion
        try {
            const file = item.isSymlink ? await this.sftp.stat(item.fullPath) : item
            if (version !== this.navigationVersion) { return }
            if (file.isDirectory) {
                await this.navigate(item.fullPath)
            } else if (previewType(item.name)) {
                this.previewTrigger = row
                await this.showLocation({ path: this.path, file: { ...item, size: file.size } }, null)
            } else {
                await this.download(item.fullPath, file.mode, file.size)
            }
        } catch (error) {
            if (version === this.navigationVersion) { this.notifications.error(error.message) }
        }
    }

    async downloadItem (item: SFTPFile): Promise<void> {
        if (item.isDirectory) {
            await this.downloadFolder(item)
            return
        }

        if (item.isSymlink) {
            const target = path.resolve(this.path, await this.sftp.readlink(item.fullPath))
            const stat = await this.sftp.stat(target)
            if (stat.isDirectory) {
                await this.downloadFolder(item)
                return
            }
            await this.download(item.fullPath, stat.mode, stat.size)
            return
        }

        await this.download(item.fullPath, item.mode, item.size)
    }

    async openCreateDirectoryModal (): Promise<void> {
        const modal = this.ngbModal.open(SFTPCreateDirectoryModalComponent)
        const directoryName = await modal.result.catch(() => null)
        if (directoryName?.trim()) {
            this.sftp.mkdir(path.join(this.path, directoryName)).then(() => {
                this.notifications.notice('The directory was created successfully')
                this.navigate(path.join(this.path, directoryName))
            }).catch(() => {
                this.notifications.error('The directory could not be created')
            })
        }
    }

    async upload (): Promise<void> {
        const transfers = await this.platform.startUpload({ multiple: true })
        await Promise.all(transfers.map(t => this.uploadOne(t)))
    }

    async uploadFolder (): Promise<void> {
        const transfer = await this.platform.startUploadDirectory()
        await this.uploadOneFolder(transfer)
    }

    async uploadOneFolder (transfer: DirectoryUpload, accumPath = ''): Promise<void> {
        const savedPath = this.path
        for(const t of transfer.getChildrens()) {
            if (t instanceof DirectoryUpload) {
                try {
                    await this.sftp.mkdir(path.posix.join(this.path, accumPath, t.getName()))
                } catch {
                    // Intentionally ignoring errors from making duplicate dirs.
                }
                await this.uploadOneFolder(t, path.posix.join(accumPath, t.getName()))
            } else {
                await this.sftp.upload(path.posix.join(this.path, accumPath, t.getName()), t)
            }
        }
        if (this.path === savedPath) {
            await this.navigate(this.path)
        }
    }

    async uploadOne (transfer: FileUpload): Promise<void> {
        const savedPath = this.path
        await this.sftp.upload(path.join(this.path, transfer.getName()), transfer)
        if (this.path === savedPath) {
            await this.navigate(this.path)
        }
    }

    async download (itemPath: string, mode: number, size: number): Promise<void> {
        const transfer = await this.platform.startDownload(path.basename(itemPath), mode, size)
        if (!transfer) {
            return
        }
        this.sftp.download(itemPath, transfer)
    }

    async downloadFolder (folder: SFTPFile): Promise<void> {
        try {
            const transfer = await this.platform.startDownloadDirectory(folder.name, 0)
            if (!transfer) {
                return
            }

            try {
                await FileTransfer.during(transfer, folder.name, async () => {
                    const total = await this.calculateFolderSizeAndUpdate(folder, transfer)
                    transfer.setTotalSize(total)
                    await this.downloadFolderRecursive(folder, transfer, '')
                    if (transfer.isCancelled()) { throw new Error('Download cancelled') }
                    transfer.setStatus('')
                    transfer.setCompleted(true)
                })
            } catch (error) {
                transfer.cancel()
                throw error
            } finally {
                transfer.close()
            }
        } catch (error) {
            this.notifications.error(`Failed to download folder: ${error.message}`)
        }
    }

    private async calculateFolderSizeAndUpdate (folder: SFTPFile, transfer: DirectoryDownload) {
        let totalSize = 0
        const items = await this.sftp.readdir(folder.fullPath)
        for (const item of items) {
            if (transfer.isCancelled()) { throw new Error('Download cancelled') }
            if (item.name === '.' || item.name === '..') { continue }
            if (item.isSymlink) { throw new Error('Directory contains a symbolic link') }
            if (!item.name || path.basename(item.name) !== item.name || item.name.includes('\\')) {
                throw new Error('Invalid remote filename')
            }
            if (item.isDirectory) {
                totalSize += await this.calculateFolderSizeAndUpdate(item, transfer)
            } else {
                totalSize += item.size
            }
        }
        return totalSize
    }

    private async downloadFolderRecursive (folder: SFTPFile, transfer: DirectoryDownload, relativePath: string): Promise<void> {
        const items = await this.sftp.readdir(folder.fullPath)

        for (const item of items) {
            if (transfer.isCancelled()) {
                throw new Error('Download cancelled')
            }

            if (item.name === '.' || item.name === '..') { continue }

            const itemRelativePath = relativePath ? `${relativePath}/${item.name}` : item.name
            if (item.isSymlink || !item.name || path.basename(item.name) !== item.name || item.name.includes('\\')) {
                throw new Error('Invalid or symbolic link entry')
            }

            transfer.setStatus(itemRelativePath)
            if (item.isDirectory) {
                await transfer.createDirectory(itemRelativePath)
                await this.downloadFolderRecursive(item, transfer, itemRelativePath)
            } else {
                const fileDownload = await transfer.createFile(itemRelativePath, item.mode, item.size)
                const tracked = new FolderFileDownload(fileDownload, transfer)
                await this.sftp.download(item.fullPath, tracked, () => transfer.isCancelled())
            }
        }
    }

    getModeString (item: SFTPFile): string {
        const s = 'SGdrwxrwxrwx'
        const e = '   ---------'
        const c = [
            0o4000, 0o2000, C.S_IFDIR,
            C.S_IRUSR, C.S_IWUSR, C.S_IXUSR,
            C.S_IRGRP, C.S_IWGRP, C.S_IXGRP,
            C.S_IROTH, C.S_IWOTH, C.S_IXOTH,
        ]
        let result = ''
        for (let i = 0; i < c.length; i++) {
            result += item.mode & c[i] ? s[i] : e[i]
        }
        return result
    }

    get resumableProvider (): SFTPContextMenuItemProvider|undefined {
        return this.contextMenuProviders.find(p => p.startResumableUpload)
    }

    async restoreCheckpoint (): Promise<void> { await this.resumableProvider?.restoreCheckpoint?.(this) }

    async uploadResumable (): Promise<void> {
        await this.resumableProvider?.startResumableUpload?.(this)
    }

    async collect (item: SFTPFile, selection = false): Promise<void> {
        const basket = this.basket
        if (!basket) { return }
        let text = item.fullPath
        if (selection) {
            const range = window.getSelection()
            const root = this.host.nativeElement.querySelector('.preview-body')
            if (!root || !range?.anchorNode || !range.focusNode || !root.contains(range.anchorNode) || !root.contains(range.focusNode)) {
                this.notifications.error('请先在当前文本或 Markdown 中选择内容')
                return
            }
            text = range.toString()
        }
        if (/(^|\/)(\.env(?:\.|$)|\.ssh\/|id_(rsa|ed25519)|credentials)|\.(key|pem|p12)$/i.test(item.fullPath)) {
            const answer = await this.platform.showMessageBox({type:'warning', message:'文件名可能涉及敏感信息，仍加入本机草稿？',
                detail:item.fullPath,buttons:['取消','加入'],cancelId:0,defaultId:0})
            if (answer.response !== 1 || basket !== this.basket || this.disposedPanel) { return }
        }
        try {
            basket.add(item.fullPath,text,item.fullPath)
            this.notifications.notice('已加入草稿上下文（' + basket.clips.length + ' 项）')
        } catch (e) { this.notifications.error(e.message) }
    }

    supportsText (file: SFTPFile): boolean {
        return !!file.isRegular && !file.isSymlink && [null,'code','markdown'].includes(previewType(file.name))
    }

    openTextTool (item: SFTPFile, log: boolean): void {
        if (!this.supportsText(item) || this.ngbModal.hasOpenModals()) { return }
        const session = this.session, client = session.ssh, shell = this.shellSession
        const modal = this.ngbModal.open(log ? LogReaderComponent : RemoteEditorComponent,
            { size: 'xl', backdrop: 'static', keyboard: log })
        Object.assign(modal.componentInstance, { ssh: client, path: item.fullPath,
            available: this.fileList?.filter(f => this.supportsText(f) && f.size <= 524288).slice(0,300) ?? [],
            live: () => !this.disposedPanel && session.open && session === this.session && client === session.ssh &&
                shell === this.shellSession && !!shell?.open })
        modal.closed.subscribe(() => {
            if (log || this.disposedPanel || this.session !== session || this.shellSession !== shell) { return }
            if (!this.preview) { void this.navigate(this.path, false) }
            else if (this.preview.fullPath === item.fullPath) {
                const old = this.preview
                void this.sftp.stat(item.fullPath).then(latest => {
                    if (old === this.preview && !this.disposedPanel) { this.preview = latest }
                }).catch(() => null)
            }
        })
    }

    async buildContextMenu (item: SFTPFile): Promise<MenuItemOptions[]> {
        let items: MenuItemOptions[] = []
        for (const section of await Promise.all(this.contextMenuProviders.map(x => x.getItems(item, this)))) {
            items.push({ type: 'separator' })
            items = items.concat(section)
        }
        const menu = items.slice(1)
        if (this.basket) { menu.unshift({ label: '路径加入草稿上下文', click: () => { void this.collect(item) } }) }
        if (this.supportsText(item)) {
            menu.unshift({ label: '分段日志 / 实时跟随…', click: () => this.openTextTool(item, true) })
            if (item.size <= 524288) { menu.unshift({ label: '编辑文本…', click: () => this.openTextTool(item, false) }) }
        }
        return menu
    }

    async showContextMenu (item: SFTPFile, event: MouseEvent): Promise<void> {
        event.preventDefault()
        this.platform.popupContextMenu(await this.buildContextMenu(item), event)
    }

    get shouldShowCWDTip (): boolean {
        return !window.localStorage.sshCWDTipDismissed
    }

    dismissCWDTip (): void {
        window.localStorage.sshCWDTipDismissed = 'true'
    }

    editPath (): void {
        this.editingPath = this.path
    }

    confirmPath (): void {
        if (this.editingPath === null) {
            return
        }
        this.navigate(this.editingPath)
        this.editingPath = null
    }

    close (): void {
        this.closed.emit()
    }

    clearFilter (): void {
        this.showFilter = false
        this.filterText = ''
        this.updateFilteredList()
    }

    onFilterChange (): void {
        clearTimeout(this.filterTimer)
        this.filterTimer = setTimeout(() => this.updateFilteredList(true), 110)
    }

    private updateFilteredList (reset = false): void {
        clearTimeout(this.filterTimer)
        const needle = this.showFilter ? this.filterText.trim().toLowerCase() : ''
        const files = this.fileList ?? []
        this.filteredFileList = needle ? files.filter(item => item.name.toLowerCase().includes(needle)) : files
        this.updateWindow(undefined, reset)
    }
}
