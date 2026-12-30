import * as russh from 'russh'
import * as shellQuote from 'shell-quote'
import { tmuxThemes } from 'tabby-terminal'
import type { SSHSession } from './ssh'

const installer: string = require('../../../contrib/tmux-presets/manage.py')
const assets = {
    'source-machine.tmux.conf': require('../../../contrib/tmux-presets/source-machine.tmux.conf'),
    'mg-window-label': require('../../../contrib/tmux-window-labels/mg-window-label'),
    'window-labels.conf': require('../../../contrib/tmux-window-labels/window-labels.conf'),
    'window-labels.colors': require('../../../contrib/tmux-window-labels/window-labels.colors'),
    'window-labels.map': require('../../../contrib/tmux-window-labels/window-labels.map'),
}

export interface TmuxPresetOptions {
    theme: string
    labels: 'process'|'directory'|'name'
    position: 'top'|'bottom'
    processColors: boolean
    base: boolean
    reload: boolean
}

export interface PresetPlan { token: string, skip: boolean, message: string }
export function deployTmuxPreset (session: SSHSession, options: TmuxPresetOptions, action: 'install'|'remove', socket: string, expected: string): Promise<string> {
    return requestPreset(session, options, action, socket, expected) as Promise<string>
}
export function previewTmuxPreset (session: SSHSession, options: TmuxPresetOptions, action: 'install'|'remove', socket: string): Promise<PresetPlan> {
    return requestPreset(session, options, 'preview-' + action, socket) as Promise<PresetPlan>
}

// Fixed bundled installer only; never send input to a shell pane or start an SSH connection.
async function requestPreset (session: SSHSession, options: TmuxPresetOptions, action: string, socket: string, expected?: string): Promise<string|PresetPlan> {
    if (!session.open || !(session.ssh instanceof russh.AuthenticatedSSHClient)) { throw new Error('SSH 已断开') }
    if (socket && (!socket.startsWith('/') || socket.includes('\0'))) { throw new Error('tmux socket 必须是绝对路径') }
    const ssh = session.ssh
    const encode = (s: string) => Buffer.from(s, 'utf8').toString('base64')
    const theme = tmuxThemes.find(t => t.id === options.theme)
    if (!theme) { throw new Error('未知的 tmux 配色') }
    const args = encode(JSON.stringify({ ...options, socket, action, expected, themes: [theme], assets }))
    const cmd = shellQuote.quote(['python3', '-I', '-c', `import base64;exec(base64.b64decode('${encode(installer)}'))`, args])
    let done = false
    let channel: russh.Channel|undefined
    let timer: ReturnType<typeof setTimeout>|undefined
    const subscriptions: { unsubscribe (): void }[] = []
    const run = async () => {
        const ch = await ssh.activateChannel(await ssh.openSessionChannel())
        if (done) { void ch.close().catch(() => null); throw new Error('SSH 请求已过期') }
        channel = ch
        const result = new Promise<string|PresetPlan>((resolve, reject) => {
            const chunks: Buffer[] = []
            let size = 0
            const finish = () => {
                const frame = Buffer.concat(chunks).toString('utf8').trim().split('\n').pop()
                if (!frame?.startsWith('TABBY_PRESET:')) { reject(new Error('未收到安装回执，请检查 Python 3、SSH exec 和目标配置')); return }
                try {
                    const receipt = JSON.parse(frame.slice('TABBY_PRESET:'.length))
                    const message = String(receipt.message).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 768)
                    if (receipt.ok === true && action.startsWith('preview-')) {
                        const plan = receipt.message
                        if (!plan || !/^[a-f0-9]{64}$/.test(plan.token) || typeof plan.skip !== 'boolean' || typeof plan.message !== 'string') {
                            reject(new Error('预览回执无效')); return
                        }
                        resolve({ token: plan.token, skip: plan.skip, message: plan.message.slice(0, 256) }); return
                    }
                    if (receipt.ok === true) { resolve(message) } else { reject(new Error(message)) }
                } catch (e) { reject(e) }
            }
            subscriptions.push(ch.data$.subscribe(data => {
                size += data.length
                if (size > 8192) { reject(new Error('远端回执超出限制')) } else { chunks.push(Buffer.from(data)) }
            }), ch.eof$.subscribe(finish), ch.closed$.subscribe(finish))
        })
        return (await Promise.all([ch.requestExec(cmd), result]))[1]
    }
    try {
        return await Promise.race([run(), new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('超时，远端状态未知；请检查后再试')), 25000)
        })])
    } finally {
        done = true
        clearTimeout(timer)
        subscriptions.forEach(s => s.unsubscribe())
        void channel?.close().catch(() => null)
    }
}
