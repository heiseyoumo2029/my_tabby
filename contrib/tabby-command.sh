# Optional Bash/Zsh helper, only for interactive non-tmux SSH terminals.
# Source this file, then use: tby ls -la
# Only explicit invocations are reported; no traps, history reads, eval or startup edits.
tby() {
    [ "$#" -gt 0 ] || return 2
    if [ -n "${TMUX-}" ] || [ ! -t 1 ]; then
        "$@"
        return $?
    fi
    local _tb_line _tb_dir _tb_status
    _tb_line=$(printf '%q ' "$@") || return 1
    _tb_line=${_tb_line% }
    _tb_dir=$PWD
    case "$_tb_dir" in *[[:cntrl:]]*) _tb_dir='' ;; esac
    _tb_line=${_tb_line//\\/\\\\}
    _tb_line=${_tb_line//;/\\x3b}
    _tb_dir=${_tb_dir//\\/\\\\}
    printf '\033]633;P;Cwd=%s\007\033]633;C\007\033]633;E;%s\007' "$_tb_dir" "$_tb_line"
    "$@"
    _tb_status=$?
    printf '\033]633;D;%s\007' "$_tb_status"
    return "$_tb_status"
}
