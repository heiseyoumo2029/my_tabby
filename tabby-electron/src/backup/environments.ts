// The live working copy is config.yaml + its local encrypted owner. A locked
// library never needs its passphrase in a background save handler.
import { isDeepStrictEqual } from 'util'
import type { Vault } from 'tabby-core'
import { check } from './envelope'
import { Library, LibraryEntry, newEntry } from './library'
import { inspect, Snapshot } from './snapshot'

export function workingCopy (current: Vault): Snapshot {
    return inspect({ ...current, scope: 'full' }, 'full')
}

export function checkpoint (lib: Library, owner: string, live: Snapshot): boolean {
    const entry = lib.entries.find(e => e.id === owner)
    check(entry?.snapshot.scope === 'full', '当前环境在本机库中不存在；请恢复原库，或用「从当前新建」将现状保存为新环境。')
    if (isDeepStrictEqual(entry.snapshot, live)) { return false }
    entry.snapshot = live
    return true
}

export function prepareSwitch (lib: Library, owner: string | null, current: Vault,
    target: LibraryEntry, mode: 'existing' | 'clone' | 'blank', source: string): Snapshot {
    const live = workingCopy(current)
    check(target.snapshot.scope === 'full' && target.id !== owner, '只能切换到其他整套环境。')
    if (owner && (mode !== 'clone' || lib.entries.some(e => e.id === owner))) {
        checkpoint(lib, owner, live)
    } else if (mode !== 'clone') {
        // First managed switch must never discard the previous unnamed environment.
        lib.entries.push(newEntry('切换前的本机环境 ' + new Date().toISOString(), live, source))
    }
    if (mode !== 'existing') {
        if (mode === 'clone') { target.snapshot = live }
        lib.entries.push(target)
    }
    return target.snapshot
}
