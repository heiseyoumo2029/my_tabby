/* Diagnostic only. Requires the workflow's isolated SSHD + tmux socket. */
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const russh = require('russh')
const { Terminal } = require('@xterm/headless')
const { quote } = require('shell-quote')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const tmux = (...args) => execFileSync(process.env.TMUX_BINARY, args, { encoding: 'utf8' })
const paneCommand = side => quote(['python3', path.resolve('tabby-ssh/test/tmuxGrid.fixture.py'), side])
async function main () {
    assert.ok(process.env.TMUX_TMPDIR && process.env.TEST_SSH_KEY)
    const cases = Object.entries({
        unix: {}, oldConpty: { backend: 'conpty', buildNumber: 19045 },
        newConpty: { backend: 'conpty', buildNumber: 22631 },
    }).map(([label, windowsPty]) => [label, new Terminal({ allowProposedApi: true, cols: 80, rows: 24, windowsPty })])
    let conn, channel
    try {
        const left = tmux('new-session', '-dP', '-F', '#{pane_id}', '-s', 'grid', paneCommand('L')).trim()
        tmux('set-option', '-t', 'grid', 'status', 'off')
        const right = tmux('split-window', '-dhP', '-F', '#{pane_id}', '-t', left, paneCommand('R')).trim()
        const client = await russh.SSHClient.connect(await russh.SshTransport.newSocket('127.0.0.1:' + process.env.TEST_SSH_PORT), async () => true)
        const key = await russh.KeyPair.parse(fs.readFileSync(process.env.TEST_SSH_KEY, 'utf8'))
        conn = await client.authenticateWithKeyPair(os.userInfo().username, key, null)
        assert.ok(conn instanceof russh.AuthenticatedSSHClient)
        channel = await conn.activateChannel(await conn.openSessionChannel())
        channel.data$.subscribe(bytes => { for (const [, term] of cases) term.write(new Uint8Array(bytes)) })
        await channel.requestPTY('xterm-256color', { columns: 80, rows: 24, pixWidth: 0, pixHeight: 0 })
        await channel.requestExec(quote([process.env.TMUX_BINARY, '-u', 'attach', '-t', 'grid']))

        const ttys = [left, right].map(id => tmux('display-message', '-p', '-t', id, '#{pane_tty}').trim())
        const kernelSizes = () => ttys.map(tty => execFileSync('stty', ['-F', tty, 'size'], { encoding: 'utf8' }).trim())
        async function compare (cols, rows, stage, interval = 400, attempts = 12) {
            let mismatch = 'no frame yet'
            for (let i = 0; i < attempts; i++) {
                await sleep(interval)
                const [a, b] = [left, right].map(id => tmux('capture-pane', '-p', '-t', id).trimEnd().split('\n'))
                const frameReady = (lines, side) => lines.length === rows && lines.every((s, y) =>
                    s.startsWith(side) && s.endsWith(String.fromCharCode(65 + y % 26)) && s.includes(String(y).padStart(2, '0')))
                if (!frameReady(a, 'L') || !frameReady(b, 'R') || a[0].length + b[0].length + 1 !== cols) {
                    mismatch = JSON.stringify({ server: [a[0], b[0]], rows: [a.length, b.length],
                        sizes: tmux('list-panes', '-F', '#{window_width}x#{window_height} #{pane_width}x#{pane_height}').trim(),
                        client: tmux('list-clients', '-F', '#{client_width}x#{client_height}').trim(), kernel: kernelSizes() })
                    continue
                }
                mismatch = ''
                for (const [label, term] of cases) {
                    for (let y = 0; y < rows; y++) {
                        const buf = term.buffer.active
                        const actual = buf.getLine(buf.viewportY + y)?.translateToString(false, 0, cols)
                        const x = a[y].length
                        if (!actual || actual.slice(0, x) !== a[y] || actual.slice(x + 1) !== b[y] || !['│', '|'].includes(actual[x])) {
                            mismatch = JSON.stringify({ label, y, actual, left: a[y], right: b[y] })
                            break
                        }
                    }
                    if (mismatch) break
                }
                if (!mismatch) {
                    console.log(stage + ': ' + cols + 'x' + rows + ' exact pane and divider match on unix, oldConpty and newConpty')
                    return
                }
            }
            assert.fail(stage + ': ' + mismatch)
        }
        await compare(80, 24, 'attach', 75, 60)
        async function resize (cols, rows) {
            for (const [, term] of cases) term.resize(cols, rows)
            await channel.resizePTY({ columns: cols, rows, pixWidth: 0, pixHeight: 0 })
        }
        await resize(117, 32)
        // Distinguish a slow pane resize from a bad repaint. Polling tmux itself
        // wakes the 3.0a server loop; stty reads the kernel PTY without doing so.
        try {
            await compare(117, 32, 'grow with rapid server queries', 75, 18)
        } catch (error) {
            console.log('rapid-query observation:', error.message)
        }
        console.log('pane kernel sizes before idle:', kernelSizes())
        await sleep(750)
        console.log('pane kernel sizes after idle:', kernelSizes())
        await compare(117, 32, 'grow after idle')
        await resize(61, 19)
        await compare(61, 19, 'shrink')
        await resize(81, 27)
        await resize(125, 33)
        await resize(79, 23)
        await compare(79, 23, 'rapid resize')
        tmux('select-pane', '-t', right)
        await compare(79, 23, 'pane switch')
    } finally {
        if (channel) await channel.close().catch(() => null)
        if (conn instanceof russh.AuthenticatedSSHClient) await conn.disconnect()
        for (const [, term] of cases) term.dispose()
        try { tmux('kill-session', '-t', 'grid') } catch {}
    }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
