export type Bindings = Record<string, (string|string[])[]>
export const baseKeys: Bindings = {
    'ssh-project-search': ['Ctrl-Alt-F'],
    ...Object.fromEntries(Array.from({length:9}, (_,i) => ['ssh-pane-slot-' + (i+1), ['Ctrl-Alt-Shift-' + (i+1)]])),
    'ssh-recent': ['Ctrl-Alt-U'], 'ssh-next-task': ['Ctrl-Alt-N'],
    'ssh-capture': ['Ctrl-Alt-H'], 'ssh-journal': ['Ctrl-Alt-Y'], 'ssh-hosts': ['Ctrl-Alt-G'],
    'ssh-jump': ['Ctrl-P'], 'ssh-tmux-tree': ['Ctrl-Alt-P'], 'ssh-tasks': ['Ctrl-Alt-J'],
    'ssh-compose': ['Ctrl-Alt-E'], 'ssh-projects': ['Ctrl-Alt-W'], 'ssh-dual': ['Ctrl-Alt-D'],
    'ssh-zoom': ['Ctrl-Alt-Z'], 'ssh-read-markdown': ['Ctrl-Alt-M'], 'ssh-read-pdf': ['Ctrl-Alt-R'],
}
export const keyPlans: Record<string, Bindings> = {
    '默认': baseKeys,
    'tmux 优先': { ...baseKeys, 'ssh-jump': ['Ctrl-Alt-Q'], 'ssh-tmux-tree': ['Ctrl-Alt-P'] },
    'VS Code 风格': { ...baseKeys, 'ssh-projects': [['Ctrl-K', 'Ctrl-W']], 'ssh-dual': [['Ctrl-K', 'Ctrl-D']],
        'ssh-compose': [['Ctrl-K', 'Ctrl-E']], 'ssh-zoom': [['Ctrl-K', 'Ctrl-Z']] },
}

export function captureKeys (config: Record<string, unknown>, current?: Record<string, unknown>): Bindings {
    const result: Bindings = {}
    for (const id of Object.keys(baseKeys)) {
        // Older snapshots predate some managed commands. Preserve their current bindings.
        const value = Object.prototype.hasOwnProperty.call(config,id) ? config[id] : current?.[id]
        const entries = typeof value === 'string' ? [value] : value
        if (!Array.isArray(entries) || entries.length > 32 || !entries.every(item => {
            const sequence = Array.isArray(item) ? item : [item]
            return sequence.length > 0 && sequence.length <= 32 && sequence.every(x => typeof x === 'string' && x.length > 0 && x.length <= 128)
        })) {
            throw new Error('无效的快捷键配置')
        }
        result[id] = entries
    }
    return result
}

// Compare full sequences as well as a single key shadowing a multi-key prefix.
export function keyConflicts (config: Record<string, unknown>, memos: { shortcut: string }[], plan: Bindings): string[] {
    const used: { id: string, seq: string[] }[] = []
    const errors = new Set<string>()
    const norm = (s: string) => s.replace(/⌥/g, 'Alt').replace(/⌘|Super|Win/g, 'Meta').toLowerCase()
    function visit (branch: Record<string, unknown>, prefix = '') {
        for (const key of Object.keys(branch)) {
            const id = prefix + key
            const managed = Object.prototype.hasOwnProperty.call(plan, id)
            const raw = managed ? plan[id] : branch[key]
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                visit(raw as Record<string, unknown>, id + '.')
                continue
            }
            for (const binding of Array.isArray(raw) ? raw : [raw]) {
                const seq = Array.isArray(binding) ? binding : [binding]
                if (!seq.length || !seq.every(x => typeof x === 'string' && x)) { continue }
                used.push({ id, seq: seq.map(norm) })
            }
        }
    }
    visit(config)
    if (Array.isArray(memos)) {
        memos.forEach((m, i) => {
            if (typeof m?.shortcut === 'string' && m.shortcut) {
                used.push({ id: '备忘录 #' + (i + 1), seq: [norm(m.shortcut)] })
            }
        })
    }
    const relevant = new Set([...Object.keys(baseKeys), 'ssh-colors', 'ssh-color-1', 'ssh-color-2', 'ssh-color-3', 'ssh-upload-clipboard-image', 'ssh-tmux-copy', 'ssh-repair'])
    for (const [i, a] of used.entries()) {
        if (a.seq[0] === 'ctrl-b') { errors.add('Ctrl-B · tmux 默认前缀 / ' + a.id) }
        for (let j = i + 1; j < used.length; j++) {
            const b = used[j]
            if (a.id === b.id || !(relevant.has(a.id) || relevant.has(b.id) || a.id.startsWith('备忘录') || b.id.startsWith('备忘录'))) { continue }
            if (a.id.startsWith('备忘录') || b.id.startsWith('备忘录')) {
                const memo = a.id.startsWith('备忘录') ? a : b
                const other = memo === a ? b : a
                if (other.seq.includes(memo.seq[0])) { errors.add(memo.seq[0] + ' · ' + other.id + ' / ' + memo.id) }
                continue
            }
            const n = Math.min(a.seq.length, b.seq.length)
            if (a.seq.slice(0, n).every((s, j) => s === b.seq[j])) {
                errors.add(a.seq.slice(0, n).join(' → ') + ' · ' + a.id + ' / ' + b.id)
            }
        }
    }
    return [...errors]
}
