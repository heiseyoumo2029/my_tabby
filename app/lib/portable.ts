import * as path from 'path'
import * as fs from 'fs'
import * as electron from 'electron'

// Capture Electron's original directory before a portable data/ changes userData.
// Do not accept a system write destination from imported configuration.
process.env.TABBY_SYSTEM_CONFIG_PATH = path.join(electron.app.getPath('userData'), 'config.yaml')

const appPath = path.dirname(electron.app.getPath('exe'))

const portableData = path.join(appPath, 'data')
if (fs.existsSync(portableData)) {
    console.log('reset user data to ' + portableData)
    electron.app.setPath('userData', portableData)
}
