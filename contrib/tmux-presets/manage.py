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


def build_files(req):
    files = {k: v.replace('\r\n', '\n') for k, v in req['assets'].items()}
    if set(files) != NAMES:
        raise ValueError('资源清单不匹配')
    themes = {t['id']: t for t in req['themes']}
    t = themes[req['theme']]
    mode, pos = req['labels'], req['position']
    if mode not in ('process', 'directory', 'name') or pos not in ('top', 'bottom'):
        raise ValueError('标签或位置选项无效')
    bg, fg, ac, hi, edge = [t[k] for k in ('bar', 'fg', 'active', 'highlight', 'accent')]
    if not all(re.fullmatch(r'#[0-9a-fA-F]{6}', v) for v in (bg, fg, ac, hi, edge)):
        raise ValueError('无效色值')
    lines = [
        'set -g status on', 'set -g status-position ' + pos,
        'set -g status-style "bg=%s,fg=%s"' % (bg, fg),
        'setw -g window-status-style "bg=%s,fg=%s"' % (bg, fg),
        'setw -g window-status-current-style "bg=%s,fg=%s,bold"' % (ac, hi),
        'set -g pane-border-style "fg=%s"' % ac,
        'set -g pane-active-border-style "fg=%s"' % edge,
        'set -g message-style "bg=%s,fg=%s"' % (ac, hi),
        'set -g mode-style "bg=%s,fg=%s"' % (edge, bg),
    ]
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
    # Ship the reviewed base as an opt-in layer. Do not source the legacy paths
    # or rebind reload to ~/.tmux.conf (the target may use XDG instead).
    original = files.pop('source-machine.tmux.conf')
    header = ''
    if req.get('base') is True:
        header = '\n'.join(line for line in original.splitlines()
                           if not line.startswith(('source-file ', 'bind r '))) + '\n'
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
    if action == 'remove' and not root.exists():
        return '没有已安装的预设'
    root.mkdir(mode=0o700, exist_ok=True)
    if root.is_symlink() or root.stat().st_uid != os.geteuid() or root.stat().st_mode & 0o077:
        raise ValueError('预设目录不安全，请检查所有者和权限')
    lock = os.open(str(root), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        old = read_config(main)
        raw = old or b''
        matches = list(REF.finditer(raw))
        if raw.count(b'# tabby-preset-v1') != len(matches) or len(matches) > 1:
            raise ValueError('配置中的托管行已手改或重复，不覆盖')
        if action == 'remove' and not matches:
            return '未发现托管行，配置未改动'
        if action == 'install':
            version, files = build_files(req)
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
                    subprocess.run(cmd + ['source-file', str(overlay.with_name('appearance.conf'))], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=4, check=True)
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
