import * as fs from 'fs'
import * as path from 'path'
import * as yaml from 'js-yaml'
import { writeFile } from 'atomically'


const root = process.env.TABBY_CONFIG_DIRECTORY!
const primary = path.join(root, 'config.yaml')
const legacyWorking = path.join(root, 'environment-working.yaml')
const ownedDirectory = path.join(root, 'my_tabby')
const ownedWorking = path.join(ownedDirectory, 'environment-working.yaml')
// Keep existing named environments in place. Never migrate by timestamp or
// assume that an older working file is safe to overwrite.
const working = fs.existsSync(legacyWorking) ? legacyWorking : ownedWorking
export const systemConfigPath = process.env.TABBY_SYSTEM_CONFIG_PATH || primary
// Installed builds use a separate working file once the library takes ownership.
// Portable builds already have an independent working directory.
const separate = path.relative(primary, systemConfigPath) === ''
export let configPath = separate && fs.existsSync(working) ? working : primary
const legacyConfigPath = path.join(process.env.TABBY_CONFIG_DIRECTORY!, '../terminus', 'config.yaml')


export function migrateConfig (): void {
    if (process.env.TABBY_SAFE_MODE === '1' || configPath !== primary || !separate) { return }
    if (fs.existsSync(legacyConfigPath) && (
        !fs.existsSync(configPath) ||
        fs.statSync(configPath).mtime < fs.statSync(legacyConfigPath).mtime
    )) {
        fs.writeFileSync(configPath, fs.readFileSync(legacyConfigPath))
    }
}

function parseConfig (content: string): any {
    const value = yaml.load(content)
    if (!value || Object.getPrototypeOf(value) !== Object.prototype || Array.isArray(value)) {
        throw new Error('Invalid configuration document')
    }
    const record = value as Record<string, unknown>
    if (record.encrypted && (!record.vault || typeof record.vault !== 'object')) {
        throw new Error('Incomplete encrypted configuration')
    }
    return value
}

export async function restoreConfigBackup (): Promise<void> {
    if (configPath === ownedWorking) { checkOwnedDirectory() }
    const backup = configPath + '.backup'
    if (!fs.lstatSync(backup).isFile() || !fs.lstatSync(configPath).isFile()) { throw new Error('Not a regular configuration file') }
    const content = fs.readFileSync(backup, 'utf8')
    parseConfig(content)
    const current = fs.readFileSync(configPath, 'utf8')
    let broken = false
    try { parseConfig(current) } catch { broken = true }
    if (!broken) { throw new Error('Configuration changed') }
    fs.writeFileSync(configPath + '.damaged-' + Date.now(), current, { flag: 'wx', mode: 0o600 })
    await writeFile(configPath, content, { encoding: 'utf8', mode: 0o600 })
}

export function loadConfig (): any {
    migrateConfig()

    if (fs.existsSync(configPath)) {
        if (configPath === ownedWorking) { checkOwnedDirectory() }
        return parseConfig(fs.readFileSync(configPath, 'utf8'))
    } else {
        return {}
    }
}

function checkOwnedDirectory (): void {
    if (!fs.lstatSync(ownedDirectory).isDirectory() ||
        (fs.existsSync(ownedWorking) && !fs.lstatSync(ownedWorking).isFile())) {
        throw new Error('Invalid my_tabby working directory or file')
    }
}

export async function saveConfig (content: string, independent = false): Promise<string> {
    parseConfig(content)
    const target = independent && separate ? working : configPath
    if (target === ownedWorking) {
        await fs.promises.mkdir(ownedDirectory, { mode: 0o700, recursive: true })
        checkOwnedDirectory()
        if (configPath === primary && (fs.existsSync(legacyWorking) || fs.existsSync(ownedWorking))) {
            throw new Error('Working configuration changed; restart before switching')
        }
    }
    await writeFile(target, content, { encoding: 'utf8', mode: 0o600 })
    configPath = target
    await writeFile(target + '.backup', content, { encoding: 'utf8', mode: 0o600 }).catch(() => console.warn('Could not update configuration backup'))
    return target
}
