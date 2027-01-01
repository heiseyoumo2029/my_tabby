import { MenuItemOptions } from 'tabby-core'
import { SFTPFile } from '../session/sftp'
import { SFTPPanelComponent } from '../components/sftpPanel.component'

/**
 * Extend to add items to the SFTPPanel context menu
 */
export abstract class SFTPContextMenuItemProvider {
    weight = 0

    restoreCheckpoint?: (panel: SFTPPanelComponent) => Promise<void>
    startResumableUpload?: (panel: SFTPPanelComponent) => Promise<void>

    abstract getItems (item: SFTPFile, panel: SFTPPanelComponent): Promise<MenuItemOptions[]>
}
