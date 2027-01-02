#!/usr/bin/env bash
# The last look at a new template before it is saved. The user's setup commands ran on it as the same
# user, so they can have changed anything that the setup script left there.
#
# Prints one line, `t3-check:ok` or `t3-check:` and a sentence that the user can read. No line at all
# means that a login shell, which is how Boat runs this, ended before it.
set -uo pipefail

fail() {
  printf '\nt3-check:%s\n' "$1"
  exit 0
}

state_dir="$HOME/.t3/userdata"
service=t3code.service
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

# T3 on a fork is a service, which has none of Boat's variables, and reads them from such a shell.
shell="$(env -i HOME="$HOME" USER="$(id -un)" PATH=/usr/local/bin:/usr/bin:/bin \
  timeout 30 bash -ilc 'echo "t3-shell:${ASCII_API_URL:+boat}"' </dev/null 2>/dev/null)"
case "$shell" in
  *t3-shell:boat*) ;;
  *t3-shell:*) fail "A login shell on the VM lost Boat's variables. Setup commands have to keep what is in ~/.bashrc and ~/.profile." ;;
  *) fail "A login shell on the VM ends before it runs a command. Check what the setup commands add to ~/.bashrc and ~/.profile." ;;
esac

for file in "$HOME/.local/bin/t3" "$HOME/.t3/boat/start-condition" "$HOME/.t3/boat/start"; do
  [ -x "$file" ] || fail "T3 Code is no longer complete on the VM. Setup commands must not change ~/.t3 or ~/.local/bin/t3."
done
[ "$(systemctl --user is-enabled "$service")" = enabled ] ||
  fail "The T3 Code service would not start on a new VM."

# Every fork would otherwise share one identity.
[ "$(systemctl --user show "$service" --property=Result --value)" = exec-condition ] ||
  fail "The T3 Code service ran on the template. Setup commands must not start it."
for identity in "$state_dir"/environment-id* "$state_dir/boat-thread-vm-request" "$state_dir/secrets/server-signing-key.bin"; do
  [ ! -e "$identity" ] || fail "T3 Code already has an identity on the template. Setup commands must not start it."
done

sync
printf '\nt3-check:ok\n'
