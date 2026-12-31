import { commandSlots, commandId } from './session/shellCommands'
import { ConfigProvider } from 'tabby-core'

/** @hidden */
export class SSHConfigProvider extends ConfigProvider {
    defaults = {
        ssh: {
            warnOnClose: false,
            workbenchEnabled: true,
            taskNotifications: false,
            remotePathLinks: true,
            autoFitTmuxWindow: true,
            imagePasteMode: 'smart',
            tmuxAppearance: null,
            commands: Object.fromEntries(commandSlots.map(n => [n, { text: '', execute: false }])),
            winSCPPath: null,
            agentType: 'auto',
            agentPath: null,
            x11Display: null,
            knownHosts: [],
            verifyHostKeys: true,
        },
        hotkeys: {
            'ssh-jump': ['Ctrl-P'],
            'ssh-tmux-tree': ['Ctrl-Alt-P'],
            'ssh-tasks': ['Ctrl-Alt-J'],
            'ssh-compose': ['Ctrl-Alt-E'],
            'ssh-read-markdown': ['Ctrl-Alt-M'],
            'ssh-upload-clipboard-image': ['Ctrl-Alt-V'],
            'restart-ssh-session': [],
            'launch-winscp': [],
            'open-sftp': [],
            'ssh-reset-input-modes': [],
            ...Object.fromEntries(commandSlots.map(n => [commandId(n), []])),
        },
    }

    platformDefaults = { }
}
