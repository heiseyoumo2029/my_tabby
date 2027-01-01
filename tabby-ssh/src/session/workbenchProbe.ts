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
        if action not in ('list', 'focus', 'status'): result(error='SSH 已离开 tmux')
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
    def inspect_prompt(selector):
        # Explicitly opted-in watch only. Never transmit the sampled text.
        tail = run('capture-pane', '-p', '-t', selector).rstrip().splitlines()[-8:]
        prompt = re.compile(r'(?:\[y/n\]|\(y/n\)|would you like to (?:proceed|run)|do you want to (?:proceed|allow)|enter to confirm|是否(?:继续|允许|执行)|按回车确认)', re.I)
        done = re.compile(r'^\s*(?:[✓✔✅]\s*)?(?:task completed(?: successfully)?|all tasks completed|任务已完成|全部任务已完成|所有任务已完成)[.!。！]?\s*$', re.I)
        return dict(waiting=any(prompt.search(line[:512]) for line in tail),
               finished=any(done.fullmatch(line[:512]) for line in tail))
    if action in ('buffer-info', 'buffer-read'):
        import time, base64
        # tmux buffers are server-wide, not pane-local. Inspect metadata first;
        # never export the contents until the user confirms the specific buffer.
        def latest():
            rows = run('list-buffers', '-F', '#{buffer_name}|#{buffer_size}|#{buffer_created}').splitlines()
            if not rows: result(error='tmux 暂无复制缓冲区，试试 Shift + 拖选')
            parts = rows[0].split('|')
            if len(parts) != 3 or not re.fullmatch(r'[\w.-]{1,128}', parts[0]) or not parts[1].isdigit():
                result(error='无法确认 tmux 缓冲区')
            return parts
        buf, size, created = latest()
        token = '|'.join((buf, size, created))
        size = int(size)
        if not 0 < size <= 8388608: result(error='tmux 缓冲区为空或超过 8 MiB，请分段复制')
        item = dict(token=token, size=size, age=max(0, int(time.time()) - int(created)) if created.isdigit() else -1)
        if action == 'buffer-read':
            if wanted != focus or name != token: result(error='窗格或缓冲区已变化，请重新复制')
            raw = subprocess.check_output(command + ['save-buffer', '-b', buf, '-'], stderr=subprocess.PIPE, timeout=5)
            if len(raw) != size or '|'.join(latest()) != token: result(error='缓冲区已变化，请重新复制')
            if b'\x00' in raw: result(error='无法复制二进制内容')
            raw.decode('utf-8')
            item['data'] = base64.b64encode(raw).decode('ascii')
        result(focus=focus, path='', panes=[], clipboard=item)
    if action == 'observe':
        wanted_ids = json.loads(name)
        if not isinstance(wanted_ids, dict) or len(wanted_ids) > 8: result(error='无效的关注清单')
        samples = {}
        fmt = identity + '|#{window_activity}|#{window_bell_flag}|#{pane_dead}|#{pane_dead_status}|#{pane_current_command}'
        for line in run('list-panes', '-a', '-F', fmt).splitlines():
            ident = line.split('|', 1)[0]
            if ident not in wanted_ids: continue
            sample = dict(line=line)
            if wanted_ids[ident] is True:
                _, sess, win, pane, _ = ident.split(':')
                selector = sess + ':' + win + '.' + pane
                try:
                    if run('display-message', '-p', '-t', selector, identity) == ident:
                        sample.update(inspect_prompt(selector))
                except subprocess.SubprocessError: pass
            samples[ident] = sample
        result(focus=focus, path='', panes=[], samples=samples)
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
    if action in ('list', 'status'):
        fmt = '\t'.join([identity, '#{session_name}', '#{window_name}', '#{window_index}.#{pane_index}',
                         '#{pane_title}', '#{pane_current_command}', '#{pane_current_path}', '#{window_activity}', '#{pane_dead}'])
        by_group = {}
        for item in processes.values():
            by_group.setdefault((item['tty'], item['pgrp']), []).append(item['name'])
        rows = []
        lines = run('display-message', '-p', '-c', tty, '-t', target + ':', fmt) if action == 'status' else run('list-panes', '-a', '-F', fmt)
        for line in lines.splitlines():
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
    if action == 'capture':
        import base64
        # Ranges count physical grid rows backwards from the bottom (1 = last).
        if name == 'screen':
            span = []
        else:
            if not re.fullmatch(r'[1-9]\d{0,4}:[1-9]\d{0,4}', name): result(error='无效的捕获范围')
            first, last = map(int, name.split(':'))
            if not 1 <= first <= last <= 20000: result(error='范围应在 1–20000 行内')
            height, history = map(int, run('display-message', '-p', '-t', selector, '#{pane_height} #{history_size}').split())
            if first > height + history: result(error='指定内容不在 tmux 保留范围内')
            span = ['-S', str(max(-history, height - last)), '-E', str(height - first)]
        with subprocess.Popen(command + ['capture-pane', '-p', '-t', selector] + span,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
            raw = child.stdout.read(8388609)
            if len(raw) > 8388608:
                child.kill()
                result(error='超过 8 MiB，请缩小捕获范围')
            if child.wait(timeout=3): result(error='无法捕获指定范围')
        if run('display-message', '-p', '-t', selector, identity) != wanted:
            result(error='捕获期间窗格已变化')
        result(focus=wanted, path='', panes=[], captured=base64.b64encode(raw).decode('ascii'))
    if action == 'prompt':
        result(focus=focus, path='', panes=[], **inspect_prompt(selector))
    if action.startswith('rename-') or action == 'new-session':
        if not re.fullmatch(r'[\w][\w -]{0,47}', name): result(error='名称只允许字母、数字、中文、下划线、空格和短横线')
    if action == 'jump':
        if sess != target: run('switch-client', '-c', tty, '-t', sess)
        run('select-window', '-t', sess + ':' + win, ';', 'select-pane', '-t', selector)
    elif action == 'new-session': run('new-session', '-d', '-s', name)
    elif action == 'new-here':
        # -c accepts a tmux format, not a shell command. Escape literal # in paths.
        cwd = run('display-message', '-p', '-t', selector, '#{pane_current_path}')
        if not cwd.startswith('/') or any(ord(c) < 32 for c in cwd) or not os.path.isdir(cwd):
            result(error='无法确认窗格工作目录')
        run('new-window', '-d', '-t', sess + ':', '-c', cwd.replace('#', '##'))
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
