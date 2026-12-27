#!/bin/sh
# Install just the window-label extension for the current user.
set -eu
src=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
dst="$HOME/.config/tmux"
config=${1:-"$HOME/.tmux.conf"}
if [ "$#" -gt 1 ]; then echo '用法：sh install.sh [tmux 主配置文件]' >&2; exit 2; fi
if [ "$#" -eq 0 ] && [ ! -e "$config" ] && [ -f "${XDG_CONFIG_HOME:-$HOME/.config}/tmux/tmux.conf" ]; then
    config="${XDG_CONFIG_HOME:-$HOME/.config}/tmux/tmux.conf"
fi
for cmd in tmux python3; do
    command -v "$cmd" >/dev/null || { echo "缺少依赖：$cmd" >&2; exit 1; }
done
[ -r /proc/self/stat ] || { echo '进程识别需要 Linux /proc。' >&2; exit 1; }
[ ! -e "$config" ] || [ -f "$config" ] || { echo "主配置不是普通文件：$config" >&2; exit 1; }
for name in mg-window-label window-labels.conf window-labels.map window-labels.colors; do
    if [ -L "$dst/$name" ] || { [ -e "$dst/$name" ] && ! cmp -s -- "$src/$name" "$dst/$name"; }; then
        echo "保留已有文件，中止安装：$dst/$name（请先备份并手动合并）" >&2; exit 1
    fi
done
mkdir -p -- "$dst" "$(dirname -- "$config")"
for name in mg-window-label window-labels.conf window-labels.map window-labels.colors; do
    mode=644
    [ "$name" != mg-window-label ] || mode=755
    if [ ! -e "$dst/$name" ]; then install -m "$mode" -- "$src/$name" "$dst/$name"; fi
done
[ -x "$dst/mg-window-label" ] || chmod u+x -- "$dst/mg-window-label"
line='source-file ~/.config/tmux/window-labels.conf'
if ! grep -qxF -- "$line" "$config" 2>/dev/null; then
    if [ -f "$config" ]; then
        backup=$(mktemp -- "$config.before-window-labels.XXXXXXXX")
        cp -p -- "$config" "$backup"
        printf '原配置备份：%s\n' "$backup"
    fi
    printf '\n# mgraftcp 窗口标签\n%s\n' "$line" >> "$config"
fi
printf '已安装到 %s；主配置：%s\n' "$dst" "$config"
if tmux list-sessions >/dev/null 2>&1; then
    tmux source-file "$dst/window-labels.conf"
    echo '已加载到当前 tmux 服务。'
else
    echo '下次启动 tmux 自动加载。'
fi
