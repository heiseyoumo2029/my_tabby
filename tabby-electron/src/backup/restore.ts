import { ConfigService, ProfilesService } from 'tabby-core'
import { ElectronService } from '../services/electron.service'
import { check, seal } from './envelope'
import { inspect, mergeSSH, Snapshot } from './snapshot'

export function requireEncryptedLocal (config: ConfigService): void {
    check(config.store.encrypted === true && config.store.vault && !config.store.configSync?.auto,
        '请先启用 Vault → 加密配置，并关闭 Tabby Web 自动同步。')
}

export async function applySnapshot (s: Snapshot, rollbackPass: string, config: ConfigService, profiles: ProfilesService,
    electron: ElectronService, active: () => void, confirm: (title: string, detail: string) => Promise<void>,
    saveNew: (packet: Buffer, filename: string) => Promise<void>): Promise<string> {
    requireEncryptedLocal(config)
    check(electron.BrowserWindow.getAllWindows().filter(w => !w.isDestroyed() && !w.getParentWindow()).length === 1,
        '请先关闭其他 Tabby 窗口（不必关闭标签），以免不同窗口同时改写配置。')
    const full = s.scope === 'full'
    check(!full || !config.activeEnvironmentId, '正在管理整套环境。请在「我的配置库」导入此文件并切换，以便先保存当前环境。')
    await confirm(full ? '切换整套配置并替换当前 Vault？' : '合并 SSH 连接和凭据？',
        '快照含 ' + (s.config.profiles?.length ?? 0) + ' 个连接和 ' + s.secrets.length + ' 条 Vault 记录。' +
        (full ? '只继续导入本人信任的配置；其中可能包含启动命令。下一步必须将当前环境另存为加密快照，使用当前快照或配置库的口令。' :
            '同一连接的名称和基础参数会更新，其他连接保留。快照也可能包含连接内保存的密码。'))
    await config.withEncryptedSnapshot(async current => {
        active()
        if (!full) { return mergeSSH(current, s, p => profiles.getConfigProxyForProfile(p)) }
        await saveNew(await seal(inspect({ ...current, scope: 'full' }, 'full'), rollbackPass), 'before-switch-' + Date.now() + '.tabbyenc')
        active()
        return { config: s.config, secrets: s.secrets }
    }, full ? { expected: null, next: null } : undefined)
    return full ? '已切换。请重启 Tabby，使插件和快捷键全部生效。' : 'SSH 配置已合并并加密保存。重新打开连接即可使用。'
}
