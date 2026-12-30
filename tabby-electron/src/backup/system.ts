import { lstatSync, promises as fs } from 'fs'
import { dirname, join, relative } from 'path'
import * as yaml from 'js-yaml'
import type { ConfigService } from 'tabby-core'
import { BackupError, check, maxLibraryPacket, seal } from './envelope'
import { readPacket, writeNewPacket } from './files'
import { commitLibrary } from './library'
import { workingCopy } from './environments'
import type { Snapshot } from './snapshot'

export async function systemFile (file: string): Promise<Buffer|null> {
    try {
        const stat = await fs.lstat(file)
        check(stat.isFile() && !stat.isSymbolicLink(), 'system 不是普通文件；请检查配置路径。')
        return await readPacket(file, maxLibraryPacket)
    } catch (e) {
        if (e.code === 'ENOENT') { return null }
        throw e
    }
}

function parse (data: Buffer): any {
    const config: any = yaml.load(data.toString('utf8'))
    check(config && typeof config === 'object' && !Array.isArray(config) &&
        (config.version == null || Number.isInteger(config.version) && config.version >= 0 && config.version <= 8) &&
        (config.encrypted ? config.vault && typeof config.vault.contents === 'string' :
            config.version != null || config.terminal || config.ssh || Array.isArray(config.profiles)) &&
        (config.profiles == null || Array.isArray(config.profiles)) && (config.groups == null || Array.isArray(config.groups)),
    'Tabby 配置无效或版本过新。')
    return config
}

// Match the installed app's startup order without changing the system write target.
export function installedSources (system: string, exists: (file: string) => boolean): string[] {
    const root = dirname(system)
    const old = join(root, 'environment-working.yaml')
    const sources = exists(system) ? [system] : []
    if (exists(old)) { return [old, ...sources] }
    const owned = join(root, 'my_tabby', 'environment-working.yaml')
    try {
        if (exists(owned) && lstatSync(dirname(owned)).isDirectory() && lstatSync(owned).isFile()) {
            sources.unshift(owned)
        }
    } catch { /* A missing or inaccessible working copy must not hide system. */ }
    return sources
}

export async function createBlankPortableConfig (local: string): Promise<void> {
    await commitLibrary(local, null, Buffer.from('version: 8\n'))
}

// Existing portable data always wins, including a previously saved blank config.
// Never migrate another library's owner or sync account.
export async function offerSystemCopy (source: string, local: string, ask: (detail: string) => Promise<boolean>): Promise<void> {
    if (!relative(source, local) || await systemFile(local)) { return }
    const data = await systemFile(source)
    check(data, '未找到旧配置，请重新选择。')
    const wrapper = parse(data)
    const warning = wrapper.encrypted ? '副本沿用原 Vault 口令。' : '原配置未整体加密，便携工作副本也将以原格式保存，请妥善保管。'
    const yes = await ask(source + '\n将整套配置和 Vault 复制到本包 data，原文件不变。配置可能含启动命令，请仅加载可信来源。' + warning +
        '\n不复制同步账号、配置库和运行中的标签。')
    if (!yes) { return }
    delete wrapper.configSync
    delete wrapper.managedEnvironmentId
    delete wrapper.managedTabRecovery
    wrapper.localSystemCopy = true
    await commitLibrary(local, null, Buffer.from(yaml.dump(wrapper)))
}

export async function readSystem (file: string, config: ConfigService, pass: string) {
    const bytes = await systemFile(file)
    check(bytes, '未找到 system，请检查原版 Tabby 配置路径。')
    const wrapper = parse(bytes)
    check(!wrapper.vault || pass, '请填写 system 的原 Vault 口令。')
    try {
        const snapshot = workingCopy(await config.readSystemSnapshot(wrapper, pass))
        return { bytes, wrapper, snapshot }
    } catch (e) {
        if (e instanceof BackupError) { throw e }
        throw new BackupError('无法打开 system，请检查原 Vault 口令和配置版本。')
    }
}

export async function replaceSystem (file: string, previous: Awaited<ReturnType<typeof readSystem>>, next: Snapshot,
    config: ConfigService, pass: string, repeat: string, libraryPass: string, backup: string, guard: () => void): Promise<void> {
    check(next.scope === 'full', '只能用整套配置覆盖 system。')
    check(!previous.wrapper.configSync?.auto, '请在原版 Tabby 关闭自动同步后重试。')
    check(pass && (previous.wrapper.vault || (pass.length >= 16 && pass === repeat)), '原系统没有 Vault，请输入新的 system 口令（至少 16 字符）并重复确认。')
    const vault = await config.encryptSystemSnapshot({ config: next.config, secrets: next.secrets }, pass)
    const packet = Buffer.from(yaml.dump({ encrypted: true, vault, configSync: previous.wrapper.configSync }))
    check(packet.length <= maxLibraryPacket, '新配置过大。')
    const rollback = await seal(previous.snapshot, libraryPass)
    guard()
    await writeNewPacket(backup, rollback)
    guard()
    // Commit under a local lock and re-check the original bytes after the dialog and backup.
    await commitLibrary(file, previous.bytes, packet)
}
