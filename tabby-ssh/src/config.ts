import { commandSlots, commandId } from './session/shellCommands'
import { ConfigProvider } from 'tabby-core'

/** @hidden */
export class SSHConfigProvider extends ConfigProvider {
    defaults = {
        ssh: {
            warnOnClose: false,
            autoFitTmuxWindow: true,
            commands: Object.fromEntries(commandSlots.map(n => [n, { text: '', execute: false }])),
            winSCPPath: null,
            agentType: 'auto',
            agentPath: null,
            x11Display: null,
            knownHosts: [],
            verifyHostKeys: true,
        },
        hotkeys: {
            'ssh-read-markdown': ['Ctrl-Alt-M'],
            'restart-ssh-session': [],
            'launch-winscp': [],
            'open-sftp': [],
            'ssh-reset-input-modes': [],
            ...Object.fromEntries(commandSlots.map(n => [commandId(n), []])),
        },
    }

    platformDefaults = { }
}
