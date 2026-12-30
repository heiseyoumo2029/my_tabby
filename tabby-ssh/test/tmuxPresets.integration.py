"""Remote CI only: exercise the bundled installer against isolated HOME and tmux socket."""
import base64
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path


here = Path(__file__).resolve().parents[2] / 'contrib'
installer = here / 'tmux-presets/manage.py'
src = here / 'tmux-window-labels'
assets = {p: (src / p).read_text() for p in ('mg-window-label', 'window-labels.conf', 'window-labels.colors', 'window-labels.map')}
assets['source-machine.tmux.conf'] = (here / 'tmux-presets/source-machine.tmux.conf').read_text()
themes = json.loads((here / 'tmux-presets/themes.json').read_text())
assert all(len(t['ansi']) == 16 for t in themes)
assert {'original', 'classic'} <= {t['id'] for t in themes}
assert len(set(t['id'] for t in themes)) == len(themes) == 20


def luminance(color):
    def linear(channel):
        return channel / 12.92 if channel <= 0.04045 else ((channel + 0.055) / 1.055) ** 2.4
    r, g, b = (linear(int(color[i:i+2], 16) / 255) for i in (1, 3, 5))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def readable(a, b, minimum=4.5):
    lo, hi = sorted([luminance(a), luminance(b)])
    assert (hi + 0.05) / (lo + 0.05) >= minimum, (a, b)


for t in themes:
    assert all(re.fullmatch(r'#[0-9a-fA-F]{6}', v) for v in t['ansi'])
    if t.get('contrast'):
        readable(t['fg'], t['bg'], 10)
        readable(t['ansi'][8], t['bg'])
        readable(t.get('barFg', t['fg']), t['bar'])
        readable(t['highlight'], t['active'])
        for color in ('#87d7ff', '#ffaf5f', '#afd7af'):
            readable(color, t['bar'])
            readable(color, t['active'])
with tempfile.TemporaryDirectory() as temp:
    home = Path(temp) / 'home with space'
    home.mkdir()
    env = dict(os.environ, HOME=str(home), XDG_CONFIG_HOME=str(home / '.config'))
    env.pop('TMUX', None)
    main = home / '.tmux.conf'
    baseline = b'set -g status-interval 7\n'
    main.write_bytes(baseline)
    sock = temp + '/tmux.sock'
    tmux = lambda *args: subprocess.check_output(['tmux', '-S', sock, *args], env=env, text=True).strip()
    opts = dict(action='install', reload=True, socket=sock, labels='directory', position='top',
                processColors=True, base=False, theme='classic', themes=themes, assets=assets)

    def deploy(ok=True, **changes):
        data = base64.b64encode(json.dumps(dict(opts, **changes)).encode()).decode()
        raw = subprocess.check_output([sys.executable, '-I', str(installer), data], env=env, text=True)
        out = json.loads(raw.split('TABBY_PRESET:')[1])
        assert out['ok'] is ok, out
        return out['message']

    tmux('-f', '/dev/null', 'new-session', '-d', 'sleep 120')
    try:
        first = deploy(action='preview-install')
        assert not first['skip'] and '首次安装' in first['message']
        assert not (home / '.tabby-tmux-presets').exists()
        main.write_bytes(baseline + b'# temporary edit\n')
        assert '变化' in deploy(False, expected=first['token'])
        main.write_bytes(baseline)
        assert '已刷新' in deploy()
        assert tmux('show-options', '-gv', 'status-position') == 'top'
        assert tmux('show-options', '-gv', '@mg-show-dir') == '1'
        same = deploy(action='preview-install', reload=False)
        assert same['skip'] and '一致' in same['message']
        before = main.read_bytes()
        root = home / '.tabby-tmux-presets'
        assert any(p.read_bytes() == baseline for p in root.glob('before-*'))
        assert '已刷新' in deploy() and main.read_bytes() == before
        assert len(list(root.glob('before-*'))) == 1
        # Original is a separate indexed-color overlay, not Classic with a new name.
        tmux('set-window-option', '-g', 'window-style', 'fg=colour123')
        tmux('set-window-option', '-g', 'window-active-style', 'fg=colour124')
        tmux('set-option', '-g', 'message-command-style', 'fg=colour125')
        keys = tmux('list-keys', '-T', 'prefix')
        assert '已刷新' in deploy(theme='original')
        assert tmux('show-options', '-gv', 'mouse') == 'off'
        assert tmux('list-keys', '-T', 'prefix') == keys
        assert tmux('show-options', '-gv', '@mg-show-dir') == '1'
        assert tmux('show-options', '-gv', '@mg-enable-colors') == '1'
        assert '@mg-label-name' in tmux('show-window-options', '-gv', 'window-status-format')
        for key, expected in {
            'status-style': 'bg=colour236,fg=colour255',
            'window-status-style': 'fg=colour51,bg=colour236',
            'window-status-current-style': 'fg=colour255,bg=colour24',
            'pane-border-style': 'fg=colour238',
            'pane-active-border-style': 'fg=colour39',
            'message-style': 'bg=colour232,fg=colour255',
            'message-command-style': 'bg=colour232,fg=colour255',
            'mode-style': 'bg=colour144,fg=black',
            'window-active-style': 'fg=colour250',
            'window-style': 'fg=colour250',
        }.items():
            show = 'show-window-options' if key.startswith(('window-', 'pane-', 'mode-')) else 'show-options'
            value = tmux(show, '-gv', key)
            assert set(value.split(',')) == set(expected.split(',')), (key, value)
        assert deploy(theme='original', action='preview-install', reload=False)['skip']
        assert '已刷新' in deploy(theme='original', processColors=False, labels='process')
        assert tmux('show-options', '-gv', '@mg-enable-colors') == '0'
        assert tmux('show-options', '-gv', '@mg-show-dir') == '0'
        for theme in ('clear', 'paper'):
            selected = next(t for t in themes if t['id'] == theme)
            assert '已刷新' in deploy(theme=theme, themes=[selected])
            for key in ('window-style', 'window-active-style'):
                style = tmux('show-window-options', '-gv', key).lower()
                assert selected['bg'] in style and selected['fg'] in style, style
            assert selected.get('barFg', selected['fg']) in tmux('show-options', '-gv', 'status-style').lower()
        assert '已刷新' in deploy(theme='classic')
        assert main.read_bytes() == before
        assert tmux('show-window-options', '-gv', 'window-style') == 'fg=colour123'
        assert tmux('show-window-options', '-gv', 'window-active-style') == 'fg=colour124'
        assert tmux('show-options', '-gv', 'message-command-style') == 'fg=colour125'
        assert '基础键位' in deploy(theme='original', base=True, action='preview-install')['message']
        deploy(theme='original', base=True, reload=False)
        tmux('source-file', str(main))
        assert tmux('show-options', '-gv', 'mouse') == 'on'
        bindings = tmux('list-keys', '-T', 'prefix')
        for binding in ('split-window -h -c', 'split-window -v -c', 'select-pane -D', 'resize-pane -L 5', 'Config reloaded..'):
            assert binding in bindings, binding
        for quote in ('‘', '’', '＇'):
            assert any(quote in line.split() and 'command-prompt' in line and 'select-window' in line
                       and 'index' in line for line in bindings.splitlines()), quote
        for t in themes:
            assert '已刷新' in deploy(theme=t['id'], labels='name', position='bottom', base=True)
            assert tmux('show-options', '-gv', 'status-position') == 'bottom'
            assert tmux('show-window-options', '-gv', 'window-status-format') == '#I:#W#F'
            assert main.read_bytes().count(b'# tabby-preset-v1') == 1
        # Read through the persisted main file, not just the live overlay.
        tmux('source-file', str(main))
        assert tmux('show-options', '-gv', 'mouse') == 'on'
        assert tmux('show-options', '-gv', 'status-interval') == '7'
        main.write_bytes(main.read_bytes() + b'# added later\n')
        deploy(action='remove')
        assert main.read_bytes() == baseline + b'# added later\n'
        main.unlink()
        other = home / 'user-config'
        other.write_bytes(baseline)
        main.symlink_to(other)
        deploy(False)
        assert other.read_bytes() == baseline
        main.unlink()
        xdg = home / '.config/tmux/tmux.conf'
        xdg.parent.mkdir(parents=True)
        xdg.write_bytes(baseline)
        deploy(theme='original', base=True, reload=False)
        assert b'# tabby-preset-v1' in xdg.read_bytes() and not main.exists()
        tmux('source-file', str(xdg))
        assert '/tmux/tmux.conf' in tmux('list-keys', '-T', 'prefix')
        deploy(action='remove')
        assert xdg.read_bytes() == baseline
    finally:
        tmux('kill-server')
print('Preset install, live switch, persistence, idempotence, opt-in base, backups, XDG and removal passed')
