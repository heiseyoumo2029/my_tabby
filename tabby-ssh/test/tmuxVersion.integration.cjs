/* Run on Linux CI with tmux and an isolated local SSH server. */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const ts = require('typescript')
const shellQuote = require('shell-quote')
const russh = require('russh')
const vm = require('node:vm')

const source = fs.readFileSync('tabby-ssh/src/session/ssh.ts', 'utf8')
const tree = ts.createSourceFile('ssh.ts', source, ts.ScriptTarget.Latest, true)
const type = tree.statements.find(x => ts.isClassDeclaration(x) && x.name.text === 'SSHSession')
const methods = ['panelReads', 'panelSnapshot', 'workbench', 'markdownContext', 'bindWatch', 'queryTmux', 'queryCurrentWorkingDirectory', 'runDirectoryProbe', 'fitTmuxWindow', 'openShellChannel',
    'startShellChannel', 'listLoginTerminals', 'bindLoginTerminal', 'shellStartQueue', 'shellIdentities', 'shellsStarted']
const members = methods.map(name => type.members.find(x => x.name?.getText(tree) === name).getText(tree)).join('\n')
const probeSource = fs.readFileSync('tabby-ssh/src/session/workingDirectoryProbe.ts', 'utf8')
const probeJS = ts.transpileModule(probeSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
const probeExports = {}
vm.runInNewContext(probeJS, { exports: probeExports })
vm.runInNewContext(ts.transpileModule(fs.readFileSync('tabby-ssh/src/session/workbenchProbe.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText, { exports: probeExports })
const js = ts.transpileModule(`class QueryTest { ${members} }\nexports.QueryTest = QueryTest`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText

const moduleExports = {}
vm.runInNewContext(js, { exports: moduleExports, russh, shellQuote, ...probeExports, Buffer, setTimeout, clearTimeout })

// Exercise the production close path on the live channel without Angular UI.
const shellTree = ts.createSourceFile('shell.ts', fs.readFileSync('tabby-ssh/src/session/shell.ts', 'utf8'), ts.ScriptTarget.Latest, true)
const shellClass = shellTree.statements.find(x => ts.isClassDeclaration(x) && x.name.text === 'SSHShellSession')
const destroy = shellClass.members.find(x => x.name?.getText(shellTree) === 'destroy').getText(shellTree)
const closingShellJS = ts.transpileModule(`class Shell extends BaseSession { ${destroy} }; exports.Shell = Shell`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
}).outputText
vm.runInNewContext(closingShellJS, { exports: moduleExports, BaseSession: class { async destroy () {} } })

async function main () {
    const version = execFileSync('tmux', ['-V'], { encoding: 'utf8' }).trim()
    assert.equal(version, `tmux ${process.env.EXPECT_TMUX_VERSION}`)
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tabby-tmux-ci-'))
    const first = path.join(temp, 'one space')
    const second = path.join(temp, 'two')
    fs.mkdirSync(first)
    fs.mkdirSync(second)
    assert.ok(process.env.TMUX_TMPDIR, 'CI must provide an isolated TMUX_TMPDIR')
    delete process.env.TMUX
    const tmux = args => execFileSync('tmux', args, { encoding: 'utf8', env: process.env })
    let connection = null
    let shell = null
    let sibling = null
    try {
        tmux(['new-session', '-d', '-s', 'tabby-test', '-c', first, 'echo OTHER.md; sleep 120'])
        tmux(['split-window', '-d', '-t', 'tabby-test', '-c', second, 'echo BROWSER_ARCHITECTURE.md; sleep 120'])
        const query = new moduleExports.QueryTest()
        const transport = await russh.SshTransport.newSocket(`127.0.0.1:${process.env.TEST_SSH_PORT}`)
        const client = await russh.SSHClient.connect(transport, async () => true)
        const key = await russh.KeyPair.parse(fs.readFileSync(process.env.TEST_SSH_KEY, 'utf8'))
        connection = await client.authenticateWithKeyPair(os.userInfo().username, key, null)
        if (!(connection instanceof russh.AuthenticatedSSHClient)) {
            throw new Error(`test SSH authentication failed: ${JSON.stringify(connection)}`)
        }
        query.ssh = connection
        const filesApi = {}
        Function('exports','require',ts.transpileModule(fs.readFileSync('tabby-ssh/src/session/remoteFiles.ts','utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
        }).outputText)(filesApi, require)
        const metrics = await filesApi.readHostSample(connection)
        assert(metrics.elapsed >= 130 && metrics.uptime > 0)
        for (const field of ['cpu','memory','disk']) { assert(metrics[field] >= 0 && metrics[field] <= 100) }
        const txt = path.join(first, "编辑 ' test.md")
        const original = Buffer.from('\ufeffa\r\nb\r\n')
        fs.writeFileSync(txt, original, {mode:0o640})
        const operate = params => filesApi.remoteFile(connection, {path:txt, ...params})
        const read = await operate({op:'read'})
        assert.deepEqual(filesApi.editableText(read.data),{text:'a\nb\n',eol:'\r\n',bom:true})
        assert.throws(() => filesApi.editableText(Buffer.from([0xff,0x81]).toString('base64')))
        const replacement = Buffer.from('内容\n'.repeat(60000))
        const update = {op:'save',digest:read.digest,token:read.token,data:replacement.toString('base64'),backup:true}
        const saved = await operate(update)
        assert.deepEqual(fs.readFileSync(txt),replacement)
        assert.deepEqual(fs.readFileSync(saved.backup),original)
        assert.equal(fs.statSync(txt).mode & 0o777,0o640)
        assert.equal(fs.statSync(saved.backup).mode & 0o777,0o600)
        await assert.rejects(operate(update),/修改/)
        const tail = await operate({op:'log',offset:-1})
        assert.deepEqual(Buffer.from(tail.data,'base64'),replacement.subarray(-65536))
        const slice = await operate({op:'log',offset:12,limit:30})
        assert.deepEqual(Buffer.from(slice.data,'base64'),replacement.subarray(12,42))
        const link = path.join(first,'link')
        fs.symlinkSync(txt,link)
        await assert.rejects(operate({op:'read',path:link}),/链接/)
        fs.renameSync(txt,txt+'.old')
        fs.writeFileSync(txt,'after rotation\n')
        assert.notEqual((await operate({op:'log',offset:-1})).id, tail.id)
        // Exercise the real russh wrapper and two independent SFTP channels.
        function sessionModule(name, replacements) {
            const api = {}
            const code = ts.transpileModule(fs.readFileSync('tabby-ssh/src/session/' + name + '.ts','utf8'), {
                compilerOptions: {module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020},
            }).outputText
            Function('exports','require',code)(api, key => replacements[key] || require(key))
            return api
        }
        const { SFTPSession } = sessionModule('sftp',{'tabby-core':{},russh:{...russh,SFTPFileType:{Directory:0, File:1, Symlink:2, Other:3}}})
        const compare = sessionModule('directoryDiff',{'./remoteFiles':filesApi})
        const trees = []
        const clients = []
        for (const name of ['left','right']) {
            const root = path.join(temp,name)
            fs.mkdirSync(root)
            const client = await connection.activateSFTP(await connection.openSessionChannel())
            clients.push(client)
            trees.push({root,client:connection,sftp:new SFTPSession(client,{get:()=>({create:()=>({debug(){}})})})})
        }
        try {
            const [a,b] = trees, check = () => {}
            fs.mkdirSync(path.join(a.root,'sub'))
            fs.writeFileSync(path.join(a.root,'sub','new.txt'),'new')
            fs.writeFileSync(path.join(a.root,'sub','hidden.log'),'hidden')
            fs.writeFileSync(path.join(a.root,'x'),'xyz')
            fs.writeFileSync(path.join(b.root,'x'),'abc')
            fs.writeFileSync(path.join(b.root,'target-only'),'do not delete')
            fs.symlinkSync(txt,path.join(a.root,'symbolic'))
            const scan = () => compare.compareTrees(a,b,'*.log',true,check)
            const changes = await scan()
            assert.equal(changes.find(c => c.name === 'symbolic').kind,'冲突')
            assert(!changes.some(c => c.name.endsWith('.log')))
            assert.equal(changes.find(c => c.name === 'x').kind,'变更')
            assert.equal(await compare.textDifference(a,b,changes.find(c => c.name === 'x'),check),'- abc\n+ xyz')
            await compare.applyChanges(a,b,changes,check,check)
            assert.equal(fs.readFileSync(path.join(b.root,'x'),'utf8'),'abc')
            assert.equal(fs.readFileSync(path.join(b.root,'sub','new.txt'),'utf8'),'new')
            assert.equal(fs.existsSync(path.join(b.root,'sub','hidden.log')),false)
            const changed = (await scan()).find(c => c.name === 'x')
            changed.selected = true
            fs.writeFileSync(path.join(b.root,'x'),'changed after compare')
            await assert.rejects(compare.applyChanges(a,b,[changed],check,check))
            const retry = (await scan()).find(c => c.name === 'x')
            retry.selected = true
            await compare.applyChanges(a,b,[retry],check,check)
            assert.equal(fs.readFileSync(path.join(b.root,'x'),'utf8'),'xyz')
            const backup = fs.readdirSync(b.root).find(s => s.startsWith('x.tabby-backup-'))
            assert.equal(fs.readFileSync(path.join(b.root,backup),'utf8'),'changed after compare')
            assert.equal(fs.readFileSync(path.join(b.root,'target-only'),'utf8'),'do not delete')
            assert.equal(fs.readdirSync(b.root).some(s => s.startsWith('.tabby-sync-')),false)
        } finally { for (const c of clients) await c.close() }
        const lines = (await query.queryTmux()).trim().split('\n')
        assert.equal(lines.length, 2)
        const panes = lines.map(line => {
            const match = /^(%[0-9]+) (.*)$/.exec(line)
            assert.ok(match, `unparseable pane: ${line}`)
            return match[1]
        })
        const dirs = await Promise.all(panes.map(async pane => (await query.queryTmux(pane)).trim()))
        assert.deepEqual(new Set(dirs), new Set([first, second]))
        const socket = tmux(['display-message', '-p', '#{socket_path}']).trim()
        assert.equal((await query.queryTmux(undefined, socket)).trim().split('\n').length, 2)
        assert.equal((await query.queryTmux(panes[0], socket, process.env.TMUX_BINARY)).trim(), dirs[0])
        query.profile = { options: {} }
        query.logger = console
        ;[shell, sibling] = await Promise.all([query.openShellChannel({}), query.openShellChannel({})])
        // Subscribe before writing so terminal output is consumed as in the UI.
        shell.data$.subscribe(() => {})
        sibling.data$.subscribe(() => {})
        const current = (ch, socketPath = '', executable = '') => query.queryCurrentWorkingDirectory(socketPath, executable, ch)
        async function waitForPath (ch, expected, label) {
            let last
            for (let i = 0; i < 30; i++) {
                try { last = await current(ch) } catch (error) { last = error.message }
                if (last === expected) return
                await new Promise(resolve => setTimeout(resolve, 100))
            }
            assert.fail(`${label}: expected ${expected}, got ${last}`)
        }
        await shell.write(Buffer.from(`cd ${shellQuote.quote([first])}\n`))
        await sibling.write(Buffer.from(`cd ${shellQuote.quote([second])}\n`))
        await waitForPath(shell, first, 'first multiplexed tab')
        await waitForPath(sibling, second, 'second multiplexed tab')
        // Attach normally (not "exec tmux") and deliberately leave both Tabby
        // override fields empty. The remote default server is isolated by CI.
        const active = dirs.indexOf(second)
        const other = 1 - active
        tmux(['select-pane', '-t', panes[active]])
        await shell.write(Buffer.from(`${shellQuote.quote([process.env.TMUX_BINARY, 'attach-session', '-t', 'tabby-test'])}\n`))
        await waitForPath(shell, second, 'tmux defaults')
        const md = await query.markdownContext(shell, '', '', true)
        assert.equal(md.path, second)
        assert.match(md.recent, /BROWSER_ARCHITECTURE\.md/)
        assert.doesNotMatch(md.recent, /OTHER\.md/)
        assert.equal((await query.markdownContext(shell, '', '', false)).recent, undefined)
        tmux(['select-pane', '-t', panes[other]])
        assert.equal(await current(shell), dirs[other])
        assert.equal(await current(shell, socket), dirs[other])
        assert.equal(await current(shell, '', process.env.TMUX_BINARY), dirs[other])
        assert.equal(await current(shell, socket, process.env.TMUX_BINARY), dirs[other])
        const watch = await query.bindWatch(shell, socket, process.env.TMUX_BINARY)
        const observed = await query.queryTmux(undefined, socket, process.env.TMUX_BINARY, watch)
        assert.equal(observed.split('|')[0], watch)
        assert.equal(watch.split(':')[3], panes[other])
        const bench = (action, id, name) => query.workbench(shell, socket, process.env.TMUX_BINARY, action, id, name)
        const snapshot = await bench('list')
        assert.equal(snapshot.focus, watch)
        const shared = await Promise.all(['list','status'].map(action => query.panelSnapshot(shell, socket, process.env.TMUX_BINARY, action)))
        assert.equal(shared[0], shared[1])
        assert.notEqual(await query.panelSnapshot(shell, socket, process.env.TMUX_BINARY, 'list'), shared[0])
        const status = await bench('status')
        assert.equal(status.panes.length, 1)
        assert.equal(status.panes[0].id, watch)
        assert.equal(snapshot.panes.length, 2)
        assert.equal(snapshot.panes.find(p => p.active).path, dirs[other])
        assert.equal((await bench('prompt', watch)).waiting, false)
        const ids = snapshot.panes.map(p => p.id)
        const otherID = ids.find(id => id !== watch)
        const capture = async (id, range) => Buffer.from((await bench('capture', id, range)).captured, 'base64').toString()
        assert.match(await capture(otherID, 'screen'), /BROWSER_ARCHITECTURE\.md/)
        assert.doesNotMatch(await capture(watch, '1:500'), /BROWSER_ARCHITECTURE\.md/)
        assert.equal((await capture(watch, '1:1')).split('\n').length, 2)
        for (const span of ['0:20','20:1','1:20001','1:3;']) await assert.rejects(bench('capture', watch, span))
        await assert.rejects(bench('capture', watch+'5', 'screen'))
        await assert.rejects(query.workbench(sibling, '', '', 'capture', watch, 'screen'))
        const batch = await bench('observe', '', JSON.stringify({ [ids[0]]: true, [ids[1]]: false }))
        assert.equal(Object.keys(batch.samples).length, 2)
        assert.equal(batch.samples[ids[0]].waiting, false)
        assert.equal(batch.samples[ids[1]].waiting, undefined)
        assert.equal(batch.samples[watch].line.split('|')[0], watch)
        const longText = '跨屏复制 中文 🎉\n'.repeat(60000) + '末尾\n\n'
        const bufPath = path.join(temp, 'large copy.txt')
        fs.writeFileSync(bufPath, longText)
        tmux(['load-buffer', bufPath])
        const metadata = (await bench('buffer-info')).clipboard
        assert.equal(metadata.size, Buffer.byteLength(longText))
        assert.equal(metadata.data, undefined)
        const full = await bench('buffer-read', watch, metadata.token)
        assert.equal(Buffer.from(full.clipboard.data, 'base64').toString(), longText)
        tmux(['set-buffer', 'different'])
        await assert.rejects(bench('buffer-read', watch, metadata.token))
        await assert.rejects(query.workbench(sibling, '', '', 'buffer-info'))

        const plain = await query.workbench(sibling, '', '', 'list')
        assert.equal(plain.path, second)
        assert.match(plain.focus, /^ssh:/)
        await assert.rejects(query.workbench(sibling, '', '', 'jump', watch))
        await assert.rejects(bench('rename-window', watch, 'bad;name'))
        await assert.rejects(bench('kill-pane', watch + '1'))
        await bench('new-session', watch, 'detached')
        const detached = (await bench('list')).panes.find(p => p.session === 'detached')
        assert.ok(detached)
        await bench('new-here', watch)
        const fresh = (await bench('list')).panes.find(p => p.session === status.panes[0].session && !ids.includes(p.id))
        assert.equal(fresh.path, dirs[other])
        await bench('kill-window', fresh.id)
        await bench('rename-session', detached.id, 'spare')
        tmux(['send-keys', '-t', detached.id.split(':')[3], '-l', 'Would you like to proceed?'])
        for (let i = 0; i < 15 && !(await bench('prompt', detached.id)).waiting; i++) await new Promise(resolve => setTimeout(resolve, 100))
        const promptState = await bench('prompt', detached.id)
        assert.equal(promptState.waiting, true)
        assert(!JSON.stringify(promptState).includes('proceed'))
        assert.equal(promptState.finished, false)
        const pane = detached.id.split(':')[3]
        tmux(['send-keys', '-t', pane, 'C-c'])
        tmux(['send-keys', '-t', pane, '-l', 'printf "Task completed\\n"'])
        tmux(['send-keys', '-t', pane, 'Enter'])
        for (let i = 0; i < 15 && !(await bench('prompt', detached.id)).finished; i++) await new Promise(resolve => setTimeout(resolve, 100))
        const completed = await bench('prompt', detached.id)
        assert.equal(completed.finished, true)
        assert(!JSON.stringify(completed).includes('Task completed'))
        await bench('rename-window', detached.id, 'review')
        await bench('rename-pane', detached.id, 'unit')
        await bench('new-window', detached.id)
        await bench('split-window', detached.id)
        const spare = (await bench('list')).panes.filter(p => p.session === 'spare')
        assert.equal(spare.length, 3)
        assert.equal(spare.find(p => p.id === detached.id).window, 'review')
        await bench('jump', detached.id)
        assert.equal((await bench('focus')).focus, detached.id)
        await bench('jump', watch)
        assert.equal((await bench('focus')).focus, watch)
        assert.ok((await bench('focus')).guard)
        tmux(['set-window-option', '-t', watch.split(':')[2], 'synchronize-panes', 'on'])
        await assert.rejects(bench('focus'), /同步输入/)
        tmux(['set-window-option', '-t', watch.split(':')[2], 'synchronize-panes', 'off'])
        await bench('kill-pane', spare.find(p => p.id !== detached.id && p.window === 'review').id)
        await bench('kill-window', spare.find(p => p.window !== 'review').id)
        await bench('kill-session', detached.id)
        await assert.rejects(bench('jump', detached.id))
        assert.equal((await bench('list')).panes.length, 2)
        tmux(['select-pane', '-t', panes[active]])
        await query.bindWatch(shell, socket, process.env.TMUX_BINARY, watch)
        assert.equal(await current(shell), dirs[other])
        assert.equal(await current(sibling), second)
        const window = tmux(['display-message', '-p', '-t', panes[0], '#{window_id}']).trim()
        const width = () => Number(tmux(['display-message', '-p', '-t', window, '#{window_width}']))
        tmux(['resize-window', '-t', window, '-x', '52', '-y', '18'])
        await query.fitTmuxWindow(sibling, socket, process.env.TMUX_BINARY)
        assert.equal(width(), 52, 'ordinary sibling tab must not resize another tab')
        await query.fitTmuxWindow(shell, socket, process.env.TMUX_BINARY, true)
        assert.equal(width(), 80, 'fit the bound client window to its attached terminal')
        async function waitForWidth (wanted) {
            for (let i = 0; i < 40 && width() !== wanted; i++) await new Promise(resolve => setTimeout(resolve, 100))
            assert.equal(width(), wanted)
        }
        await sibling.resizePTY({ columns: 108, rows: 35, pixHeight: 0, pixWidth: 0 })
        await sibling.write(Buffer.from(`${shellQuote.quote([process.env.TMUX_BINARY, 'attach-session', '-t', 'tabby-test'])}\n`))
        await waitForWidth(108)
        await sibling.resizePTY({ columns: 92, rows: 30, pixHeight: 0, pixWidth: 0 })
        await waitForWidth(92)
        await sibling.write(Buffer.from('\x02d'))
        await waitForWidth(80)
        await waitForPath(sibling, second, 'detached sibling')
        const closing = new moduleExports.Shell()
        let releases = 0
        Object.assign(closing, { shell, referenced: true, ssh: { unref () { releases++ } },
            subscriptions: { unsubscribe () {} }, serviceMessage: { complete () {} } })
        await Promise.all([closing.destroy(), closing.destroy()])
        assert.equal(releases, 1)
        shell = null
        for (let i = 0; i < 30 && tmux(['list-clients']).trim(); i++) await new Promise(resolve => setTimeout(resolve, 100))
        assert.equal(tmux(['list-clients']).trim(), '')
        assert.equal(await current(sibling), second)
        console.log(`${version}: discovered ${panes.length} panes and their working directories over SSH`)
    } finally {
        if (sibling) await sibling.close().catch(() => null)
        if (shell) await shell.close().catch(() => null)
        if (connection instanceof russh.AuthenticatedSSHClient) await connection.disconnect()
        try { tmux(['kill-server']) } catch {}
        fs.rmSync(temp, { recursive: true, force: true })
    }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
