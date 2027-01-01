import * as path from 'path'
import * as fs from 'fs'
import * as electron from 'electron'

// Capture Electron's original directory before a portable data/ changes userData.
// Do not accept a system write destination from imported configuration.
process.env.TABBY_SYSTEM_CONFIG_PATH = path.join(electron.app.getPath('userData'), 'config.yaml')

const appPath = path.dirname(electron.app.getPath('exe'))

const portableData = path.join(appPath, 'data')
// Set both locations before config.ts is imported in either process. Never
// overwrite a broken profile or its recovery records just to get a window.
const safe = process.argv.slice(1).some((arg, i, args) => arg === '--safe-mode' && !args.slice(0, i).includes('--'))
process.env.TABBY_SAFE_MODE = safe ? '1' : '0'
if (safe) {
    const isolated = fs.mkdtempSync(path.join(electron.app.getPath('temp'), 'my-tabby-safe-'))
    electron.app.setPath('userData', isolated)
    electron.app.disableHardwareAcceleration()
    process.env.TABBY_CONFIG_DIRECTORY = isolated
    process.env.TABBY_SYSTEM_CONFIG_PATH = path.join(isolated, 'config.yaml')
    process.env.TABBY_PLUGINS = ''
} else if (fs.existsSync(portableData)) {
    console.log('reset user data to ' + portableData)
    electron.app.setPath('userData', portableData)
}
