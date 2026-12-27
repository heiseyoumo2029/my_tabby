/** Let xterm's CompositionHelper handle keycode 229; never run shortcuts or
 * emit keypress text for uncommitted IME events. null = ordinary key routing. */
export function compositionKeyDecision (event: KeyboardEvent): boolean|null {
    if (event.isComposing || event.keyCode === 229 || event.key === 'Process') {
        return event.type === 'keydown' && event.keyCode === 229
    }
    return event.type === 'keypress' ? true : null
}

// The first pinyin letter can precede compositionstart. Unmodified English
// letters still arrive via browser keypress, rather than being sent at keydown.
export function deferLetterToKeypress (event: KeyboardEvent): boolean {
    return /^[a-z]$/i.test(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey
}
