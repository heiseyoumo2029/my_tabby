import * as fs from 'fs'
import * as path from 'path'
import * as yaml from 'js-yaml'
import { writeFile } from 'atomically'


const root = process.env.TABBY_CONFIG_DIRECTORY!
const primary = path.join(root, 'config.yaml')
const working = path.join(root, 'environment-working.yaml')
export const systemConfigPath = process.env.TABBY_SYSTEM_CONFIG_PATH || primary
// Installed builds use a separate working file once the library takes ownership.
// Portable builds already have an independent working directory.
const separate = path.relative(primary, systemConfigPath) === ''
export let configPath = separate && fs.existsSync(working) ? working : primary
const legacyConfigPath = path.join(process.env.TABBY_CONFIG_DIRECTORY!, '../terminus', 'config.yaml')


export function migrateConfig (): void {
    if (configPath !== primary || !separate) { return }
    if (fs.existsSync(legacyConfigPath) && (
        !fs.existsSync(configPath) ||
        fs.statSync(configPath).mtime < fs.statSync(legacyConfigPath).mtime
    )) {
        fs.writeFileSync(configPath, fs.readFileSync(legacyConfigPath))
    }
}

export function loadConfig (): any {
    migrateConfig()

    if (fs.existsSync(configPath)) {
        return yaml.load(fs.readFileSync(configPath, 'utf8'))
    } else {
        return {}
    }
}

export async function saveConfig (content: string, independent = false): Promise<string> {
    const target = independent && separate ? working : configPath
    await writeFile(target, content, { encoding: 'utf8' })
    configPath = target
    await writeFile(target + '.backup', content, { encoding: 'utf8' }).catch(() => console.warn('Could not update configuration backup'))
    return target
}
