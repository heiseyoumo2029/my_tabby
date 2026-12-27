# tmux 窗口标签：mg:cc / mg:codex

仅作用于运行 tmux 的 Linux 主机，与 Tabby 无关。使用 Python 3 标准库和可读的 /proc，无需 pip、sudo 或联网。来源机器的 tmux 版本为 3.0a。mgraftcp 不在运行时普通窗口保持原名。

目录显示开关、临时设置与永久生效方法见 [tmux-show-dir.txt](./tmux-show-dir.txt)。

## 复制和安装

将整个目录复制到运行 tmux 的目标机器（不是只复制 .conf）：

    scp -r ~/projects/tmux-window-labels 用户@目标机器:~/
    ssh 用户@目标机器
    sh ~/tmux-window-labels/install.sh

脚本安装到该用户的 ~/.config/tmux/，在主配置末尾只追加 source-file 一行。优先使用 ~/.tmux.conf；它不存在时采用已有的 XDG tmux/tmux.conf。若通过 tmux -f 启动，请手动指定对应主配置路径：

    sh ~/tmux-window-labels/install.sh "$HOME/path/to/tmux.conf"

会备份被追加的已有主配置；重复执行不会重复追加或覆盖改过的插件文件。若使用多个 socket，可在各 tmux 服务内分别执行：

    tmux source-file ~/.config/tmux/window-labels.conf

## 配置清单

| 文件 | 用途 |
| --- | --- |
| window-labels.conf | 窗口标签格式及状态栏刷新；默认前缀 mg、分隔符冒号、不显示目录 |
| window-labels.map | 进程名 → 展示别名，例如 claude → cc；修改后在下一次状态栏刷新生效 |
| window-labels.colors | 按实际进程名配置标签前景色，直连与 mgraftcp 共用；不改变活动窗口背景 |
| mg-window-label | 读取当前窗口前台进程组、识别 mgraftcp 子进程，把展示名缓存到 tmux pane 选项 |

主配置中只需要这一行：

    source-file ~/.config/tmux/window-labels.conf

要显示目录，将已安装的 window-labels.conf 中 `set -g @mg-show-dir 0` 改成 `set -g @mg-show-dir 1`，然后重新加载该文件。效果例如 `4:mg:codex · my_start`。只想临时切换：`tmux set -g @mg-show-dir 1`。只修改状态栏标签，不改窗口的实际名字；手动命名保留。若目标机自定义了 window-status-format，先对照 window-labels.conf 合并样式，以免覆盖原标签布局。

## 进程颜色

编辑目标机器上的 `~/.config/tmux/window-labels.colors`，每行是**实际进程名 颜色**。例如：

    codex       colour81
    claude      colour215
    bash        colour151
    nvim        #CBA6F7
    *           auto

`mg:cc` 的颜色改 `claude`，而不是改 `cc`。支持 `colour0` 到 `colour255`、十六进制 RGB 和 `default`（保留主题前景）。`* auto` 从固定色板按名字选色，不保证每个名字都唯一；需要两种进程一定不同就显式指定。手动命名的窗口沿用主题。修改颜色文件后等状态栏刷新，或在对应 tmux 服务中立即更新：

    ~/.config/tmux/mg-window-label "$(tmux display-message -p '#{socket_path}')"

临时关闭：`tmux set -g @mg-enable-colors 0`；永久关闭请改 `window-labels.conf` 中的同名选项。升级旧安装时，先备份安装目录，再合并新版 conf 和 helper 并复制新增的 colors 文件；原别名 map 不用换。

## 移除

从主配置删除上述 source-file 行（或恢复安装时的备份），再移走四个插件文件。新的 tmux 服务将恢复原配置；不用为了卸载而终止正在运行的会话。
