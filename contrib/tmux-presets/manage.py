"""Install only bundled tmux presets for the authenticated Unix user. Python 3.6+."""
import base64
import fcntl
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = '.tabby-tmux-presets'
REF = re.compile(rb'(?m)^source-file ~/\.tabby-tmux-presets/([a-f0-9]{64})/active\.conf # tabby-preset-v1$')
NAMES = {'mg-window-label', 'window-labels.colors', 'window-labels.conf', 'window-labels.map', 'source-machine.tmux.conf'}


def read_config(path):
    if path.is_symlink():
        raise ValueError('主配置是符号链接；请手动合并')
    if not path.exists():
        return None
    st = path.stat()
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_uid != os.geteuid() or st.st_size > 1024 * 1024:
        raise ValueError('主配置不是当前用户的普通小文件；请手动合并')
    return path.read_bytes()


# Only these styles may enter the live appearance layer. Bindings, mouse and
# terminal capabilities belong to active.conf and require a separate opt-in.
ORIGINAL_STYLES = {
    'pane-active-border-style', 'pane-border-style', 'message-style', 'message-command-style',
    'mode-style', 'status-style', 'window-status-style', 'window-status-current-style',
    'window-active-style', 'window-style',
}
EXTRA_STYLES = ('message-command-style', 'window-active-style', 'window-style')


def preserve_extra_styles(lines):
    # Capture once across Original and the high-contrast presets.
    for key in EXTRA_STYLES:
        lines.append("set -oqgF @tabby-before-%s '#{%s}'" % (key, key))


def original_layers(source, main, pos, base):
    styles = {}
    startup = []
    for line in source.splitlines():
        style = re.fullmatch(r'(?:set|setw) -g ([a-z-]+-style) ([a-z0-9,=]+)', line)
        if style and style[1] in ORIGINAL_STYLES:
            styles[style[1]] = line
        elif line.startswith('bind r '):
            # Fixed tmux arguments only, never interpolate an arbitrary user path.
            if main.name == 'tmux.conf':
                xdg = '"$XDG_CONFIG_HOME/tmux/tmux.conf"' if os.getenv('XDG_CONFIG_HOME') else '~/.config/tmux/tmux.conf'
                line = line.replace('~/.tmux.conf', xdg)
            startup.append(line)
        elif line.startswith(('bind ', 'set -g mouse ', 'set -g default-terminal ', 'set -ga terminal-overrides ')):
            startup.append(line)
    if set(styles) != ORIGINAL_STYLES:
        raise ValueError('DBDS Original 来源样式不完整')
    lines = ['set -g status on', 'set -g status-position ' + pos]
    preserve_extra_styles(lines)
    lines.extend(styles.values())
    return lines, '\n'.join(startup) + '\n' if base else ''


def build_files(req, main):
    files = {k: v.replace('\r\n', '\n') for k, v in req['assets'].items()}
    if set(files) != NAMES:
        raise ValueError('资源清单不匹配')
    themes = {t['id']: t for t in req['themes']}
    t = themes[req['theme']]
    mode, pos = req['labels'], req['position']
    if mode not in ('process', 'directory', 'name') or pos not in ('top', 'bottom'):
        raise ValueError('标签或位置选项无效')
    bg, fg, ac, hi, edge = [t[k] for k in ('bar', 'fg', 'active', 'highlight', 'accent')]
    body, bar_fg = t['bg'], t.get('barFg', fg)
    if not all(re.fullmatch(r'#[0-9a-fA-F]{6}', v) for v in (bg, fg, ac, hi, edge, body, bar_fg)):
        raise ValueError('无效色值')
    lines = [
        'set -g status on', 'set -g status-position ' + pos,
        'set -g status-style "bg=%s,fg=%s"' % (bg, bar_fg),
        'setw -g window-status-style "bg=%s,fg=%s"' % (bg, bar_fg),
        'setw -g window-status-current-style "bg=%s,fg=%s,bold"' % (ac, hi),
        'set -g pane-border-style "fg=%s"' % ac,
        'set -g pane-active-border-style "fg=%s"' % edge,
        'set -g message-style "bg=%s,fg=%s"' % (ac, hi),
        'set -g mode-style "bg=%s,fg=%s"' % ((ac, hi) if t.get('contrast') else (edge, bg)),
    ]
    original = files.pop('source-machine.tmux.conf')
    header = ''
    if t['id'] == 'original':
        lines, header = original_layers(original, main, pos, req.get('base') is True)
    elif req.get('base') is True:
        header = '\n'.join(line for line in original.splitlines()
                           if not line.startswith(('source-file ', 'bind r '))) + '\n'
    if t.get('contrast'):
        preserve_extra_styles(lines)
        lines.extend([
            'set -g message-command-style "bg=%s,fg=%s"' % (bg, bar_fg),
            'setw -g window-style "bg=%s,fg=%s"' % (body, fg),
            'setw -g window-active-style "bg=%s,fg=%s"' % (body, fg),
        ])
    # Take the original status-right only once, including when switching presets.
    lines.append("set -oqgF @mg-base-status-right '#{status-right}'")
    if mode == 'name':
        lines.extend(["set -g status-right '#{E:@mg-base-status-right}'",
                      "setw -g window-status-format '#I:#W#F'",
                      "setw -g window-status-current-format '#I:#W#F'"])
    else:
        lines.append(files.pop('window-labels.conf').replace('$HOME/.config/tmux/', '$HOME/' + ROOT + '/@VERSION@/'))
        lines.extend(['set -g @mg-show-dir %d' % (mode == 'directory'),
                      'set -g @mg-enable-colors %d' % (req['processColors'] is True)])
    files['appearance.conf'] = '\n'.join(lines) + '\n'
    files['active.conf'] = header + 'source-file ~/' + ROOT + '/@VERSION@/appearance.conf\n'
    version = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()
    files['active.conf'] = files['active.conf'].replace('@VERSION@', version)
    files['appearance.conf'] = files['appearance.conf'].replace('@VERSION@', version)
    return version, files


def install_version(root, version, files):
    dest = root / version
    if dest.is_symlink():
        raise ValueError('版本目录是符号链接')
    if not dest.exists():
        tmp = Path(tempfile.mkdtemp(dir=str(root)))
        try:
            for name, content in files.items():
                item = tmp / name
                item.write_bytes(content.encode('utf8'))
                item.chmod(0o700 if name == 'mg-window-label' else 0o600)
            os.rename(str(tmp), str(dest))
        finally:
            if tmp.exists():
                shutil.rmtree(str(tmp))
    for name, content in files.items():
        p = dest / name
        if p.is_symlink() or not p.is_file() or p.stat().st_size != len(content.encode()) or p.read_bytes() != content.encode():
            raise ValueError('已有版本文件不同，不覆盖：' + name)
    return dest / 'active.conf'


def apply(req):
    if not sys.platform.startswith('linux') or not shutil.which('tmux'):
        raise ValueError('目标需要 Linux、Python 3 和 tmux (PATH)')
    action = req['action']
    preview = action.startswith('preview-')
    if preview:
        action = action[8:]
    if action not in ('install', 'remove'):
        raise ValueError('操作不支持')
    home = Path.home()
    main = home / '.tmux.conf'
    xdg = Path(os.getenv('XDG_CONFIG_HOME') or str(home / '.config')) / 'tmux/tmux.conf'
    if not main.exists() and not main.is_symlink() and (xdg.exists() or xdg.is_symlink()):
        if not xdg.is_absolute() or home not in xdg.resolve().parents:
            raise ValueError('XDG 配置在用户主目录外，请手动合并')
        main = xdg
    root = home / ROOT
    def plan(old):
        raw = old or b''
        matches = list(REF.finditer(raw))
        if raw.count(b'# tabby-preset-v1') != len(matches) or len(matches) > 1:
            raise ValueError('配置中的托管行已手改或重复，不覆盖')
        prior = matches[0][1].decode() if matches else ''
        if root.is_symlink() or (root.exists() and (not root.is_dir() or root.stat().st_uid != os.geteuid() or root.stat().st_mode & 0o077)):
            raise ValueError('预设目录不安全，请检查所有者和权限')
        previous = {}
        if prior:
            location = root / prior
            allowed = {'active.conf', 'appearance.conf', 'mg-window-label', 'window-labels.map', 'window-labels.colors', 'window-labels.conf'}
            if location.is_symlink() or not location.is_dir():
                raise ValueError('托管版本目录丢失或异常，不自动替换')
            for item in location.iterdir():
                if item.name not in allowed or item.is_symlink() or not item.is_file() or item.stat().st_size > 65536:
                    raise ValueError('托管版本含未知文件，不自动覆盖')
                previous[item.name] = item.read_bytes().decode()
            canonical = {k: v.replace(prior, '@VERSION@') if k in ('active.conf', 'appearance.conf') else v for k, v in previous.items()}
            if hashlib.sha256(json.dumps(canonical, sort_keys=True).encode()).hexdigest() != prior:
                raise ValueError('托管版本已手改，不自动覆盖；请先备份并手动合并')
        version, files = build_files(req, main) if action == 'install' else ('', {})
        changed = prior != version
        if action == 'remove':
            detail = '移除持久引用，运行中的服务不变' if changed else '无托管行，跳过'
        else:
            detail = '首次安装' if not prior else '持久配置一致' if not changed else '切换持久配置'
            appearance = previous.get('appearance.conf', '')
            rows = lambda text: {line for line in text.splitlines() if line and not line.startswith('#')}
            public = lambda text: rows(re.sub(r'/[a-f0-9]{64}/', '/VERSION/', text))
            different = public(appearance) ^ public(files['appearance.conf'])
            if changed:
                fields = []
                if any('style ' in line and '@mg' not in line for line in different): fields.append('颜色')
                if any('status-position' in line for line in different): fields.append('位置')
                if any('@mg' in line or 'window-status-format' in line for line in different): fields.append('标签')
                if any(line.startswith(('bind ', 'set -g mouse ')) for line in
                       rows(previous.get('active.conf', '')) ^ rows(files['active.conf'])): fields.append('基础键位')
                detail += '：' + '、'.join(fields or ['资源文件'])
            detail += '；' + ('请求刷新所选 socket 的外观' if req['reload'] else '不改运行中的服务')
        token = hashlib.sha256(json.dumps([str(main), old is None, hashlib.sha256(raw).hexdigest(), action, version, req.get('socket'), req.get('reload')]).encode()).hexdigest()
        return {'token': token, 'skip': not changed and not (action == 'install' and req['reload']), 'message': detail}

    if preview:
        return plan(read_config(main))
    if req.get('expected') and req['expected'] != plan(read_config(main))['token']:
        raise ValueError('预览后配置发生变化，请重新预览')
    if action == 'remove' and not root.exists():
        return '没有已安装的预设'
    root.mkdir(mode=0o700, exist_ok=True)
    if root.is_symlink() or root.stat().st_uid != os.geteuid() or root.stat().st_mode & 0o077:
        raise ValueError('预设目录不安全，请检查所有者和权限')
    lock = os.open(str(root), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        old = read_config(main)
        check = plan(old)
        if req.get('expected') and req['expected'] != check['token']:
            raise ValueError('预览后配置发生变化，请重新预览')
        raw = old or b''
        matches = list(REF.finditer(raw))
        if raw.count(b'# tabby-preset-v1') != len(matches) or len(matches) > 1:
            raise ValueError('配置中的托管行已手改或重复，不覆盖')
        if action == 'remove' and not matches:
            return '未发现托管行，配置未改动'
        if action == 'install':
            version, files = build_files(req, main)
            overlay = install_version(root, version, files)
            line = ('source-file ~/%s/%s/active.conf # tabby-preset-v1' % (ROOT, version)).encode()
            new = REF.sub(line, raw) if matches else raw + (b'\n' if raw and not raw.endswith(b'\n') else b'') + line + b'\n'
        else:
            new = re.sub(REF.pattern + rb'\n?', b'', raw)
        backup = ''
        if new != raw:
            if old is not None:
                with tempfile.NamedTemporaryFile(prefix='before-', dir=str(root), delete=False) as f:
                    f.write(old)
                    backup = '；备份 ' + f.name
            with tempfile.NamedTemporaryFile(dir=str(main.parent), delete=False) as f:
                tmp = Path(f.name)
                try:
                    f.write(new)
                    f.flush()
                    os.fsync(f.fileno())
                    if read_config(main) != old:
                        raise ValueError('主配置在操作期间变化，未替换')
                    if old is not None:
                        os.fchmod(f.fileno(), stat.S_IMODE(main.stat().st_mode) & 0o777)
                    os.replace(str(tmp), str(main))
                finally:
                    if tmp.exists():
                        tmp.unlink()
        if action == 'remove':
            return '已解除托管，新 tmux 服务使用原配置；现有会话未动' + backup
        result = '已写入 ' + str(main) + backup
        if req['reload'] is True:
            socket = req.get('socket', '')
            if socket and not os.path.isabs(socket):
                raise ValueError(result + '；未刷新：socket 不是绝对路径')
            cmd = ['tmux'] + (['-S', socket] if socket else [])
            try:
                if subprocess.run(cmd + ['list-sessions'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3).returncode == 0:
                    refresh = ['source-file', str(overlay.with_name('appearance.conf'))]
                    theme = next(t for t in req['themes'] if t['id'] == req['theme'])
                    if theme['id'] != 'original' and not theme.get('contrast'):
                        for key in EXTRA_STYLES:
                            saved = '@tabby-before-' + key
                            refresh.extend([';', 'if-shell', '-F', '#{' + saved + '}',
                                            "set -gF %s '#{%s}' ; set -gu %s" % (key, saved, saved)])
                    subprocess.run(cmd + refresh, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=4, check=True)
                    return result + '；已刷新所选服务的外观'
            except (OSError, subprocess.SubprocessError):
                return result + '；刷新失败，下次启动时生效'
            return result + '；未连到 tmux 服务，下次启动时生效'
        return result + '；下次启动时生效'
    finally:
        os.close(lock)


if __name__ == '__main__':
    try:
        response = {'ok': True, 'message': apply(json.loads(base64.b64decode(sys.argv[1]).decode()))}
    except Exception as exc:
        response = {'ok': False, 'message': str(exc)[:384]}
    print('TABBY_PRESET:' + json.dumps(response))
