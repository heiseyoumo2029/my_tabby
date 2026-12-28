import * as path from 'path'
import * as url from 'url'
const __dirname = url.fileURLToPath(new URL('.', import.meta.url))

import config from '../webpack.plugin.config.mjs'

export default () => config({
    name: 'ssh',
    dirname: __dirname,
    rules: [{ include: path.resolve(__dirname, '../contrib'), test: /(?:manage\.py|mg-window-label|source-machine\.tmux\.conf|window-labels\.(?:conf|colors|map))$/, type: 'asset/source' }],
})
