// Only appended to a user-requested workbench operation, never regular CWD polls.
// The surrounding probe has already bound p and session to this SSH login PTY.
export const WORKBENCH_PROBE = String.raw`
action, wanted, name = json.loads(sys.argv[5])
def run(*argv):
    return subprocess.check_output(command + list(argv), stderr=subprocess.PIPE, timeout=3).decode(errors='replace').rstrip('\n')

def local_focus():
    return 'ssh:%s:%s:%s' % (session['sid'], p['pid'], p['start'])

def ai_command(root, fallback):
    # Process names only. Restrict to the pane's own foreground group.
    proc = processes.get(int(root))
    if not proc or not proc['tty']: return fallback
    for item in by_group.get((proc['tty'], proc['fg']), []):
        if item in ('codex', 'claude', 'claude-code'):
            return ('mg:' if fallback == 'mgraftcp' else '') + item
    return fallback

try:
    if not p['name'].startswith('tmux'):
        if action not in ('list', 'focus'): result(error='SSH 已离开 tmux')
        try: cwd = os.readlink('/proc/%s/cwd' % p['pid'])
        except OSError: cwd = ''
        result(focus=local_focus(), path=cwd, panes=[])
    command = [executable or 'tmux'] + (['-S', socket] if socket else [])
    clients = run('list-clients', '-F', '#{client_pid} #{client_tty} #{session_id}').splitlines()
    matches = [line.split() for line in clients if line.startswith(str(p['pid']) + ' ')]
    if len(matches) != 1: result(error='无法确认本标签的 tmux 客户端')
    _, tty, target = matches[0]
    identity = '#{pid}:#{session_id}:#{window_id}:#{pane_id}:#{pane_pid}'
    focus = run('display-message', '-p', '-c', tty, '-t', target + ':', identity)
    if not re.fullmatch(r'[0-9]+:\$[0-9]+:@[0-9]+:%[0-9]+:[0-9]+', focus):
        result(error='无法确认当前窗格')
    if action == 'focus':
        # A pane may stay open while Codex exits back to a shell. Bind the draft
        # to its foreground program as well, and never paste into synchronized panes.
        details = run('display-message', '-p', '-c', tty, '-t', target + ':',
                      identity + '|#{synchronize-panes}|#{pane_in_mode}|#{pane_dead}|#{pane_current_command}').split('|')
        if len(details) != 5 or details[0] != focus or details[1] not in ('0', 'off') or details[2:4] != ['0', '0']:
            result(error='窗格已变化、处于复制模式或开启了同步输入，仅允许编辑')
        leader = processes.get(int(focus.split(':')[-1]))
        fg = processes.get(leader['fg']) if leader else None
        if not fg or fg['tty'] != leader['tty']: result(error='无法确认窗格前台进程')
        result(focus=focus, guard='%s:%s:%s' % (fg['pid'], fg['start'], details[4]), path='', panes=[])
    if action == 'list':
        fmt = '\t'.join([identity, '#{session_name}', '#{window_name}', '#{window_index}.#{pane_index}',
                         '#{pane_title}', '#{pane_current_command}', '#{pane_current_path}', '#{window_activity}', '#{pane_dead}'])
        by_group = {}
        for item in processes.values():
            by_group.setdefault((item['tty'], item['pgrp']), []).append(item['name'])
        rows = []
        for line in run('list-panes', '-a', '-F', fmt).splitlines():
            fields = line.split('\t')
            if len(fields) != 9: continue
            ident, group, window, index, title, cmd, cwd, activity, dead = fields
            if not re.fullmatch(r'[0-9]+:\$[0-9]+:@[0-9]+:%[0-9]+:[0-9]+', ident): continue
            rows.append(dict(id=ident, session=group, window=window, index=index, title=title[:100],
                             command=ai_command(ident.split(':')[-1], cmd), path=cwd, active=ident == focus,
                             activity=int(activity or 0), dead=dead == '1'))
        result(focus=focus, path=next((r['path'] for r in rows if r['active']), ''), panes=rows)
    if not re.fullmatch(r'[0-9]+:\$[0-9]+:@[0-9]+:%[0-9]+:[0-9]+', wanted):
        result(error='无效的窗格标识')
    server, sess, win, pane, process = wanted.split(':')
    selector = sess + ':' + win + '.' + pane
    if run('display-message', '-p', '-t', selector, identity) != wanted:
        result(error='目标窗格已变化，请刷新')
    if action == 'prompt':
        # Explicitly opted-in watch only. Never transmit the sampled text.
        tail = run('capture-pane', '-p', '-t', selector).rstrip().splitlines()[-8:]
        prompt = re.compile(r'(?:\[y/n\]|\(y/n\)|would you like to (?:proceed|run)|do you want to (?:proceed|allow)|enter to confirm|是否(?:继续|允许|执行)|按回车确认)', re.I)
        done = re.compile(r'^\s*(?:[✓✔✅]\s*)?(?:task completed(?: successfully)?|all tasks completed|任务已完成|全部任务已完成|所有任务已完成)[.!。！]?\s*$', re.I)
        result(focus=focus, path='', panes=[], waiting=any(prompt.search(line[:512]) for line in tail),
               finished=any(done.fullmatch(line[:512]) for line in tail))
    if action.startswith('rename-') or action == 'new-session':
        if not re.fullmatch(r'[\w][\w -]{0,47}', name): result(error='名称只允许字母、数字、中文、下划线、空格和短横线')
    if action == 'jump':
        if sess != target: run('switch-client', '-c', tty, '-t', sess)
        run('select-window', '-t', sess + ':' + win, ';', 'select-pane', '-t', selector)
    elif action == 'new-session': run('new-session', '-d', '-s', name)
    elif action == 'new-window': run('new-window', '-d', '-t', sess + ':')
    elif action == 'split-window': run('split-window', '-d', '-t', selector)
    elif action == 'rename-session': run('rename-session', '-t', sess, name)
    elif action == 'rename-window': run('rename-window', '-t', sess + ':' + win, name)
    elif action == 'rename-pane': run('select-pane', '-t', selector, '-T', name)
    elif action == 'kill-pane': run('kill-pane', '-t', selector)
    elif action == 'kill-window': run('kill-window', '-t', sess + ':' + win)
    elif action == 'kill-session': run('kill-session', '-t', sess)
    else: result(error='不支持的操作')
    result(focus=focus, panes=[], path='')
except subprocess.CalledProcessError as e:
    result(error='tmux: ' + (e.stderr or b'').decode(errors='replace').strip()[:256])
except (OSError, ValueError, subprocess.SubprocessError) as e:
    result(error='无法操作 tmux: ' + str(e))
`
