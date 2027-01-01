import { baseKeys } from './session/shortcutPlans'
import { commandSlots, commandId } from './session/shellCommands'
import { ConfigProvider } from 'tabby-core'

/** @hidden */
export class SSHConfigProvider extends ConfigProvider {
    defaults = {
        ssh: {
            warnOnClose: false,
            workbenchEnabled: true,
            paneRecents: false,
            sleepInactive: false,
            taskNotifications: false,
            tmuxDragCopy: true,
            toolbarMode: 'auto',
            toolbarOrder: [],
            toolbarHidden: [],
            statusBar: false,
            titleFormat: '',
            remotePathLinks: true,
            autoFitTmuxWindow: true,
            imagePasteMode: 'smart',
            tmuxAppearance: null,
            colorPresets: [],
            directoryBookmarks: [],
            projects: [],
            paneSlots: [],
            syncPlans: [],
            shortcutBackup: null,
            commands: Object.fromEntries(commandSlots.map(n => [n, { text: '', execute: false }])),
            winSCPPath: null,
            agentType: 'auto',
            agentPath: null,
            x11Display: null,
            knownHosts: [],
            verifyHostKeys: true,
        },
        hotkeys: {
            ...baseKeys,
            'ssh-colors': ['Ctrl-Alt-C'],
            'ssh-color-1': ['Ctrl-Alt-1'],
            'ssh-color-2': ['Ctrl-Alt-2'],
            'ssh-color-3': ['Ctrl-Alt-3'],
            'ssh-upload-clipboard-image': ['Ctrl-Alt-V'],
            'restart-ssh-session': [],
            'launch-winscp': [],
            'open-sftp': [],
            'ssh-reset-input-modes': [],
            'ssh-tmux-copy': ['Ctrl-Alt-Shift-C'],
            'ssh-repair': [],
            ...Object.fromEntries(commandSlots.map(n => [commandId(n), []])),
        },
    }

    platformDefaults = { }
}
