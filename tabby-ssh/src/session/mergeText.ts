// Use the same bounded jsdiff implementation as the save preview. Split text
// into newline-preserving lines so a missing final newline remains an edit.
export interface Conflict {
    line: number
    base: string
    local: string
    remote: string
    choice?: 'local'|'remote'|'base'
}
interface Edit { start: number, end: number, text: string, side: 'local'|'remote' }
export interface MergePlan { pieces: (string|Conflict)[], conflicts: Conflict[] }

function edits (base: string, text: string, side: Edit['side']): Edit[]|undefined {
    const { diffLines } = require('diff/lib/diff/line.js') as typeof import('diff')
    const changes = diffLines(base,text,{ timeout:200, maxEditLength:1500 })
    if (!changes) { return undefined }
    const result: Edit[] = []
    let pos = 0, current: Edit|undefined
    for (const part of changes) {
        if (!part.added && !part.removed) { current = undefined; pos += part.count; continue }
        if (!current) {
            current = { start:pos, end:pos, text:'', side }
            result.push(current)
        }
        if (part.added) { current.text += part.value }
        else { pos += part.count; current.end = pos }
    }
    return result
}

export function mergeText (base: string, local: string, remote: string): MergePlan {
    if (local === remote || remote === base) { return { pieces:[local], conflicts:[] } }
    if (local === base) { return { pieces:[remote], conflicts:[] } }
    const manual = (): MergePlan => {
        const conflict = { line:1, base, local, remote }
        return { pieces:[conflict], conflicts:[conflict] }
    }
    const left = edits(base,local,'local'), right = edits(base,remote,'remote')
    if (!left || !right) { return manual() }
    const lines = base.match(/[^\n]*\n|[^\n]+$/g) ?? []
    const all = [...left,...right].sort((a,b) => a.start-b.start || a.end-b.end)
    const pieces: MergePlan['pieces'] = [], conflicts: Conflict[] = []
    let cursor = 0
    for (let i = 0; i < all.length;) {
        const first = i, start = all[i].start
        let end = all[i++].end
        while (i < all.length && (all[i].start < end || all[i].start === start)) {
            end = Math.max(end,all[i++].end)
        }
        pieces.push(lines.slice(cursor,start).join(''))
        const original = lines.slice(start,end).join('')
        const render = (side: Edit['side']) => {
            let at = start, value = ''
            for (let j = first; j < i; j++) {
                const e = all[j]
                if (e.side !== side) { continue }
                value += lines.slice(at,e.start).join('') + e.text
                at = e.end
            }
            return value + lines.slice(at,end).join('')
        }
        const a = render('local'), b = render('remote')
        if (a === b || b === original) { pieces.push(a) }
        else if (a === original) { pieces.push(b) }
        else {
            const conflict: Conflict = { line:start+1, base:original, local:a, remote:b }
            conflicts.push(conflict)
            pieces.push(conflict)
            if (conflicts.length > 100) { return manual() }
        }
        cursor = end
    }
    pieces.push(lines.slice(cursor).join(''))
    return { pieces, conflicts }
}

export function resolveMerge (plan: MergePlan): string {
    return plan.pieces.map(part => {
        if (typeof part === 'string') { return part }
        if (!part.choice) { throw new Error('请处理第 ' + part.line + ' 行附近的冲突') }
        return part[part.choice]
    }).join('')
}
