import * as C from 'constants'
import { posix as path } from 'path'
import { Component, Input, Output, EventEmitter, Inject, Optional } from '@angular/core'
import { FileUpload, FileDownload, DirectoryUpload, DirectoryDownload, MenuItemOptions, NotificationsService, PlatformService, TranslateService } from 'tabby-core'
import { SFTPSession, SFTPFile } from '../session/sftp'
import type { WorkspaceLayout } from './workspaceDivider.component'
import { previewType } from '../session/filePreview'
import { SSHSession } from '../session/ssh'
import { SSHShellSession } from '../session/shell'
import { SFTPSortDirection, SFTPSortField, sortSFTPFiles } from '../session/sftpSort'
import { SFTPContextMenuItemProvider } from '../api'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { SFTPCreateDirectoryModalComponent } from './sftpCreateDirectoryModal.component'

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
    @Input() layout: WorkspaceLayout = 'split'
    @Output() layoutChange = new EventEmitter<WorkspaceLayout>()
    preview: SFTPFile|null = null
    @Input() session: SSHSession
    @Input() shellSession: SSHShellSession|null = null
    @Input() resolveWorkingDirectory?: () => Promise<string|null>
    @Output() paneChosen = new EventEmitter<void>()
    @Output() closed = new EventEmitter<void>()
    connectionError = ''
    sftp: SFTPSession
    fileList: SFTPFile[]|null = null
    filteredFileList: SFTPFile[] = []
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
    @Input() sortField: SFTPSortField = 'name'
    @Output() sortFieldChange = new EventEmitter<SFTPSortField>()
    @Input() sortDirection: SFTPSortDirection = 'ascending'
    @Output() sortDirectionChange = new EventEmitter<SFTPSortDirection>()
    editingPath: string|null = null
    showFilter = false
    filterText = ''
    tmuxPanes: { id: string, label: string }[] = []

    constructor (
        private ngbModal: NgbModal,
        private notifications: NotificationsService,
        private translate: TranslateService,
        public platform: PlatformService,
        @Optional() @Inject(SFTPContextMenuItemProvider) protected contextMenuProviders: SFTPContextMenuItemProvider[],
    ) {
        this.contextMenuProviders.sort((a, b) => a.weight - b.weight)
    }

    ngOnInit (): void { void this.connect() }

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

    private navigationVersion = 0
    private lastListedPath = '/'

    ngOnDestroy (): void { this.navigationVersion++ }

    async navigate (newPath: string, fallbackOnError = true): Promise<void> {
        const version = ++this.navigationVersion
        this.preview = null
        const previousPath = this.lastListedPath
        this.path = newPath
        this.pathChange.next(this.path)

        this.clearFilter()

        let p = newPath
        this.pathSegments = []
        while (p !== '/' && p !== '.') {
            this.pathSegments.unshift({
                name: path.basename(p),
                path: p,
            })
            const parent = path.dirname(p)
            if (parent === p) {
                break
            }
            p = parent
        }

        this.fileList = null
        this.filteredFileList = []
        try {
            const files = await this.sftp.readdir(newPath)
            if (version !== this.navigationVersion) { return }
            this.fileList = files
            this.lastListedPath = newPath
        } catch (error) {
            if (version !== this.navigationVersion) { return }
            this.notifications.error(error.message)
            if (previousPath !== newPath && fallbackOnError) {
                await this.navigate(previousPath, false)
            }
            return
        }

        this.fileList = sortSFTPFiles(this.fileList, this.sortField, this.sortDirection)
        this.updateFilteredList()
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

    async open (item: SFTPFile): Promise<void> {
        const version = ++this.navigationVersion
        try {
            const file = item.isSymlink ? await this.sftp.stat(item.fullPath) : item
            if (version !== this.navigationVersion) { return }
            if (file.isDirectory) {
                await this.navigate(item.fullPath)
            } else if (previewType(item.name)) {
                this.preview = { ...item, size: file.size }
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
                const total = await this.calculateFolderSizeAndUpdate(folder, transfer)
                transfer.setTotalSize(total)
                await this.downloadFolderRecursive(folder, transfer, '')
                if (transfer.isCancelled()) { throw new Error('Download cancelled') }
                transfer.setStatus('')
                transfer.setCompleted(true)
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

    async buildContextMenu (item: SFTPFile): Promise<MenuItemOptions[]> {
        let items: MenuItemOptions[] = []
        for (const section of await Promise.all(this.contextMenuProviders.map(x => x.getItems(item, this)))) {
            items.push({ type: 'separator' })
            items = items.concat(section)
        }
        return items.slice(1)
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
        this.updateFilteredList()
    }

    private updateFilteredList (): void {
        if (!this.fileList) {
            this.filteredFileList = []
            return
        }

        if (!this.showFilter || this.filterText.trim() === '') {
            this.filteredFileList = this.fileList
            return
        }

        this.filteredFileList = this.fileList.filter(item =>
            item.name.toLowerCase().includes(this.filterText.toLowerCase()),
        )
    }
}
