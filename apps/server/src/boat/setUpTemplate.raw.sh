#!/usr/bin/env bash
# Turns a new Boat VM into the template that every cloud thread's VM is a fork of.
#
# BoatTemplateVm.ts runs this on the VM through Boat's exec. A failure ends with exit code 1 and a
# last line on stderr that the user can read, or with exit code 3 when the version has no release.
# Running it a second time on the same VM is safe.
#
#   T3_VERSION         release to install, such as 0.1.18-boat.1
#   T3_CHECKSUMS_URL   a file that exists only when the release does
#   T3_INSTALL_URL     the installer of that release
#   T3_RELEASES_URL    where the installer finds releases, instead of upstream's
#   T3_TEXT_MODEL      the model for titles and branch names, as JSON
set -euo pipefail

fail() {
  printf '%s\n' "$1" >&2
  exit "${2:-1}"
}
trap 'fail "The setup stopped at line $LINENO of its script."' ERR

# run <sentence> <command...>: a failure adds the last line the command printed to the sentence.
run() {
  local sentence="$1" log
  shift
  log="$(mktemp)"
  "$@" </dev/null >"$log" 2>&1 || fail "$sentence $(grep -v '^[[:space:]]*$' "$log" | tail -n 1)"
  cat "$log"
  rm "$log"
}

t3_home="$HOME/.t3"
state_dir="$t3_home/userdata"
boat_dir="$t3_home/boat"
service=t3code.service
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
mkdir -p "$boat_dir" "$state_dir"

# --- Boat ---

# A plain stop can save a database that was being written to in a broken state.
sudo -n touch /etc/boat-exact-stop || fail "The VM did not allow a change to its stop setting."
# The user's services then start at boot, before anybody signs in.
sudo -n loginctl enable-linger "$(id -un)" || fail "The VM could not turn on background services."

# T3 Connect is for the user's own machines. This turns it off for the server and the command line.
policy='{ "schemaVersion": 1, "organization": "Cloud", "limits": { "connect": false } }'
{ sudo -n mkdir -p /etc/t3code && sudo -n tee /etc/t3code/policy.json <<<"$policy" >/dev/null; } ||
  fail "The VM could not turn off T3 Connect."

# --- The service starts only on a fork that was made for a thread ---

# The user's services were turned on a moment ago and may still be starting.
for _ in {1..20}; do
  ! systemctl --user show-environment >/dev/null 2>&1 || break
  sleep 0.5
done
# This folder is in memory. The mark is gone at the next boot, so no fork has it.
template_mark="$XDG_RUNTIME_DIR/t3-template"
touch "$template_mark" || fail "The VM has no running systemd user session."

cat >"$boat_dir/start-condition" <<'CONDITION'
#!/usr/bin/env bash
# systemd skips the T3 service when this fails. A server that starts on the template would give
# every fork the same identity, so it starts only where Boat was given a thread to run.
[ ! -e "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/t3-template" ] || exit 1
# Boat writes the file at every boot, close to the moment this runs. The agents need it too.
for _ in {1..100}; do
  if [ -r /run/ascii-secrets/env.sh ]; then
    # A spare gets its request here once a thread claims it. A server keeps the one it started with.
    [ ! -s "$HOME/.t3/userdata/boat-thread-vm-request" ] || exit 0
    request="$(. /run/ascii-secrets/env.sh >/dev/null 2>&1; printf '%s' "${T3_BOAT_VM:-}")"
    [ -z "$request" ] || exit 0
  fi
  sleep 0.2
done
[ -s "$HOME/.t3/userdata/boat-thread-vm-request" ] || exit 1
CONDITION
chmod 700 "$boat_dir/start-condition"

# start <port> hosted|host: the starter can run this as soon as Boat accepts commands, before it
# restores services. T3_BOAT_VM holds the request. Ends once T3 Code answers on the VM.
cat >"$boat_dir/start" <<'START'
#!/usr/bin/env bash
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
port="$1"
mark="$XDG_RUNTIME_DIR/t3-hosted-$port"
request="$HOME/.t3/userdata/boat-thread-vm-request"
if [ -n "${T3_BOAT_VM:-}" ] && [ ! -s "$request" ]; then
  # The service may already be looking for it.
  (umask 077 && printf '%s\n' "$T3_BOAT_VM" >"$request.new") && mv "$request.new" "$request"
fi
if [ "$2" = hosted ]; then
  touch "$mark"
else
  ( "$HOME/.ascii/host" "$port" --public >/dev/null && touch "$mark" ) &
fi
# Boat fetches the snapshot on demand. Read ahead across the executable as it starts.
for file in "$HOME"/.t3/runtime/versions/*/t3; do
  [ -f "$file" ] || continue
  chunk=$(( ($(stat -c %s "$file") + 8388607) / 8388608 ))
  for i in {0..7}; do
    dd if="$file" of=/dev/null bs=1M skip=$((i * chunk)) count="$chunk" status=none &
  done
done
systemctl --user start --no-block t3code.service
until curl -sf -m 2 -o /dev/null "http://127.0.0.1:$port/.well-known/t3/environment"; do
  [ "$SECONDS" -lt 45 ] || exit 1
  sleep 0.1
done
wait
START
chmod 700 "$boat_dir/start"

# A drop-in, because T3 writes the unit itself anew when it updates.
drop_in_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$service.d"
mkdir -p "$drop_in_dir"
cat >"$drop_in_dir/boat.conf" <<'DROP_IN'
[Service]
ExecCondition=%h/.t3/boat/start-condition
DROP_IN

cat >"$t3_home/service.env" <<'SERVICE_ENV'
T3CODE_ENVIRONMENT_MACHINE_KIND=cloud
T3CODE_ENVIRONMENT_LABEL=Cloud
T3CODE_HOST=0.0.0.0
T3_BOAT_THREAD_VM=1
SERVICE_ENV

# --- Claude and Codex see Boat's sign-ins and the user's variables ---

# Boat writes new sign-ins at every wake, and a running server would keep the ones it started with.
for agent in claude codex; do
  agent_path="$(command -v "$agent")" || fail "Boat's VM has no $agent command."
  # A copy that the user installed counts. Boat's own `claude` finds it too, and drops the token, so that
  # a long run follows the login file that Boat renews.
  start="$agent"
  [ "$agent" != claude ] || start="$agent_path"
  cat >"$boat_dir/$agent" <<WRAPPER
#!/usr/bin/env bash
set -a
[ ! -r /run/ascii-secrets/env.sh ] || . /run/ascii-secrets/env.sh >/dev/null
set +a
PATH="\$PATH:$(dirname "$agent_path")"
exec "$start" "\$@"
WRAPPER
  chmod 700 "$boat_dir/$agent"
done

# T3's default for titles and branch names is Codex, and T3 does not fall back when a sign-in has expired.
cat >"$state_dir/settings.json" <<SETTINGS
{
  "textGenerationModelSelection": $T3_TEXT_MODEL,
  "providerInstances": {
    "claudeAgent": { "driver": "claudeAgent", "config": { "binaryPath": "$boat_dir/claude" } },
    "codex": { "driver": "codex", "config": { "binaryPath": "$boat_dir/codex" } }
  }
}
SETTINGS

# --- T3 Code ---

# The tag of a version can exist without a release of this fork.
status="$(curl -sSL --retry 3 --max-time 60 -o /dev/null -w '%{http_code}' "$T3_CHECKSUMS_URL")" ||
  fail "The VM could not reach GitHub to download T3 Code."
case "$status" in
  200) ;;
  404) fail "T3 Code $T3_VERSION has no release." 3 ;;
  *) fail "GitHub answered with HTTP $status to the download of T3 Code." ;;
esac

installer="$(mktemp)"
curl -fsSL --retry 3 --max-time 60 "$T3_INSTALL_URL" -o "$installer" ||
  fail "The VM could not download the installer of T3 Code $T3_VERSION."
run "T3 Code $T3_VERSION could not be installed." \
  env T3CODE_RELEASE_BASE_URL="$T3_RELEASES_URL" T3CODE_VERSION="$T3_VERSION" sh "$installer"
rm "$installer"
# A development build can target an older release without the private migration command.
if [ "$T3_VERSION" = "${T3_BUILD_VERSION:-}" ] && [ ! -e "$state_dir/statev2.sqlite" ]; then
  run "T3 Code could not prepare its database." "$HOME/.local/bin/t3" __boat-template-database "$state_dir"
fi
run "T3 Code could not set up its service." "$HOME/.local/bin/t3" service install
