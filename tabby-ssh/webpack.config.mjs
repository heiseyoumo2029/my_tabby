import * as path from 'path'
import * as url from 'url'
import { createRequire } from 'node:module'
const __dirname = url.fileURLToPath(new URL('.', import.meta.url))

import config from '../webpack.plugin.config.mjs'

export default () => config({
    name: 'ssh',
    // Resolve the plugin's package exports (ESM), not the legacy browser UMD build.
    alias: { 'marked$': createRequire(import.meta.url).resolve('marked') },
    dirname: __dirname,
})
