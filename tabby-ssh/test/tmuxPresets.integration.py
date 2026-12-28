"""Remote CI only: exercise the bundled installer against isolated HOME and tmux socket."""
import base64
import json
import os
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
        deploy(reload=False)
        assert b'# tabby-preset-v1' in xdg.read_bytes() and not main.exists()
        deploy(action='remove')
        assert xdg.read_bytes() == baseline
    finally:
        tmux('kill-server')
print('Preset install, live switch, persistence, idempotence, opt-in base, backups, XDG and removal passed')
