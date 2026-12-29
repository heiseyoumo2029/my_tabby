/* Run in CI: node tabby-core/test-transfer-location.cjs */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
const source = fs.readFileSync('tabby-core/src/components/transfersMenu.component.ts', 'utf8')
const tree = ts.createSourceFile('transfersMenu.component.ts', source, ts.ScriptTarget.Latest, true)
const component = tree.statements.find(node => ts.isClassDeclaration(node) && node.name.text === 'TransfersMenuComponent')
const method = component.members.find(node => node.name?.getText(tree) === 'showTransfer').getText(tree)
const js = ts.transpileModule(`class Menu { ${method} }\nexports.Menu = Menu`, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
class FileDownload { getLocalPath () { return '/tmp/file' } isCancelled () { return false } }
class DirectoryDownload { getLocalPath () { return '/tmp/folder' } isCancelled () { return false } }
const out = {}
vm.runInNewContext(js, { exports: out, FileDownload, DirectoryDownload })
const actions = []
const menu = new out.Menu()
menu.platform = { showItemInFolder: p => actions.push(['file', p]), openPath: p => actions.push(['folder', p]) }
menu.showTransfer(new FileDownload())
menu.showTransfer(new DirectoryDownload())
menu.showTransfer({ getLocalPath: () => null, isCancelled: () => false })
menu.showTransfer({ getLocalPath: () => '/tmp/cancelled', isCancelled: () => true })
assert.deepEqual(actions, [['file', '/tmp/file'], ['folder', '/tmp/folder']])
console.log('transfer location: local file, directory and unsupported transfers passed')

const rootSource = fs.readFileSync('tabby-core/src/components/appRoot.component.ts', 'utf8')
const root = ts.createSourceFile('root.ts', rootSource, ts.ScriptTarget.Latest, true)
const klass = root.statements.find(node => ts.isClassDeclaration(node) && node.name.text === 'AppRootComponent')
const methods = ['setTransfersPinned', 'showTransfers', 'onTransfersChange'].map(key => klass.members.find(node => node.name?.getText(root) === key).getText(root))
const exported = {}
vm.runInNewContext(ts.transpileModule('class Root {' + methods.join('\n') + '} exports.Root=Root', {}).outputText, { exports: exported })
const app = new exported.Root()
let opens = 0, saves = 0
app.config = { store: { appearance: {} }, save () { saves++ } }
app.activeTransfersDropdown = { open () { opens++ }, close () {} }
const task = { cancel () { assert.fail('pinning must not cancel transfers') } }
app.onTransfersChange([task])
app.setTransfersPinned(true)
app.showTransfers()
assert.equal(opens, 0)
app.setTransfersPinned(false)
app.showTransfers()
assert.equal(opens, 1)
assert.equal(saves, 2)
assert.equal(app.activeTransfers[0], task)
