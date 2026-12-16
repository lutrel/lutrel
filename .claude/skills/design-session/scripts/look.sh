#!/usr/bin/env bash
# look.sh <dark|light> | accent <berry|violet|cobalt|pine|ember|graphite>: theme without a reload.
source "$(dirname "$0")/common.sh"
case "${1:?usage: look.sh dark|light | accent <name>}" in
  dark|light)
    # ThemeProvider reads the OS scheme only on load: set the emulated scheme for later loads,
    # and swap the class it put on <html> for this one.
    ab set media "$1" >/dev/null
    ab eval "localStorage.setItem('lutrel-theme', 'system'); document.documentElement.classList.remove('light', 'dark'); document.documentElement.classList.add('$1')" >/dev/null
    ;;
  accent)
    accent="${2:?accent <name>}"
    ab eval "localStorage.setItem('lutrel-theme-accent', '$accent'); document.documentElement.dataset.accent = '$accent'" >/dev/null
    ;;
  *) echo "unknown look $1" >&2; exit 1 ;;
esac
echo ok
