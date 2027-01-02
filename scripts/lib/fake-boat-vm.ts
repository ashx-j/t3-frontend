import {
  THREAD_VM_MARKER_VARIABLE,
  THREAD_VM_REQUEST_FILE,
  THREAD_VM_REQUEST_VARIABLE,
} from "../../apps/server/src/boat/ThreadVmRequest.ts";
import { DEFAULT_PORT } from "../../apps/server/src/config.ts";
import { rawAsset } from "../../apps/server/src/rawAsset.ts";
import { CLI_RELEASE_REPOSITORY } from "../../packages/shared/src/cliRelease.ts";

const RELEASE_FILES = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases/download/*`;
const TAG_FILES = `https://raw.githubusercontent.com/${CLI_RELEASE_REPOSITORY}/*`;
const VM_ADDRESS = `http://127.0.0.1:${DEFAULT_PORT}`;

/**
 * Stands in for the T3 service. Like the real one, it starts T3 only on a VM with a thread. A dev
 * server at `webUrl` serves the web app and brings the Replay provider.
 */
export const fakeVmBoot = (webUrl?: string) => `#!/bin/bash
until [ -n "$${THREAD_VM_REQUEST_VARIABLE}" ] || [ -s "$HOME/.t3/userdata/${THREAD_VM_REQUEST_FILE}" ]; do
  sleep 0.2
done
set -a; . "$HOME/.t3/service.env"; set +a
export T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD=0 T3CODE_TELEMETRY_ENABLED=false
trap 'kill "$server"; wait "$server"; exit 0' TERM INT
while :; do
  "$HOME/.local/bin/t3" serve --base-dir "$HOME/.t3" --host 127.0.0.1 --port "$PORT" ${webUrl === undefined ? "" : `--dev-url ${webUrl} `}&
  server=$!
  echo "$server" >"$HOME/.boat-fake/server.pid"
  wait "$server"
  : >"$HOME/.boat-fake/server.pid"
  sleep 1
done
`;

/** What the setup script writes to `service.env`, for a template that was made without it. */
export const FAKE_VM_SERVICE_ENV = `T3CODE_ENVIRONMENT_MACHINE_KIND=cloud
T3CODE_ENVIRONMENT_LABEL=Cloud
${THREAD_VM_MARKER_VARIABLE}=1
`;

/** What the setup script writes to `.t3/boat/start`. Only through it does a spare learn its thread. */
export const FAKE_VM_START = /<<'START'\n([^]*?\n)START\n/.exec(
  rawAsset("boat/setUpTemplate.raw.sh"),
)![1]!;

/** Boat's `host`, which needs a variable that a VM only has in a login shell. */
export const FAKE_VM_HOST = `#!/bin/sh
[ -n "$ASCII_API_URL" ] || exit 1
echo "http://127.0.0.1:$PORT"
`;

/** For VMs that also work: the web client they use, and what a setup adds to T3 Code's files. */
export interface FakeVmService {
  readonly webUrl: string;
  readonly settings: string;
  readonly serviceEnv: string;
}

/**
 * Commands that come first on a fake VM's PATH. `setUpTemplate.raw.sh` runs there on this machine,
 * so nothing may reach its systemd, its root or its T3 Code. Every release of this fork exists, and
 * installing one gives the VM this checkout's server.
 */
export const fakeVmCommands = (node: string, serverEntry: string, service?: FakeVmService) => ({
  sudo: "#!/bin/sh\nexit 0\n",
  loginctl: "#!/bin/sh\nexit 0\n",
  busctl: "#!/bin/sh\nexit 1\n",
  systemctl: `#!/bin/sh
case "$*" in
  *is-enabled*) echo enabled ;;
  *Result*) echo exec-condition ;;
esac
`,
  // On this machine the port of a VM's T3 Code can be the one of the user's own.
  curl: `#!/bin/bash
arguments=()
for argument; do
  case "$argument" in
    ${RELEASE_FILES}) printf 200; exit ;;
    ${TAG_FILES}) installer=1 ;;
    ${VM_ADDRESS}/*) argument="http://127.0.0.1:$PORT\${argument#${VM_ADDRESS}}" ;;
  esac
  arguments+=("$argument")
done
if [ -z "$installer" ]; then
  PATH="\${PATH#*:}"
  exec curl "\${arguments[@]}"
fi
while [ "$1" != -o ]; do shift; done
echo 'mkdir -p "$HOME/.local/bin" && cp "$(command -v fake-t3)" "$HOME/.local/bin/t3"' >"$2"
`,
  // The boot script starts a server again that ended, so a restart only has to end it.
  "fake-t3": `#!/bin/bash
[ "$1" = service ] || exec "${node}" "${serverEntry}" "$@"
if [ "$2" = restart ] && [ -s "$HOME/.boat-fake/server.pid" ]; then
  kill "$(cat "$HOME/.boat-fake/server.pid")"
fi
[ "$2" = install ] || exit 0
mkdir -p "$HOME/.boat-fake" "$HOME/.ascii"
cat >"$HOME/.boat-fake/boot" <<'BOOT'
${fakeVmBoot(service?.webUrl)}BOOT
cat >"$HOME/.ascii/host" <<'HOST'
${FAKE_VM_HOST}HOST
chmod +x "$HOME/.boat-fake/boot" "$HOME/.ascii/host"
${
  service === undefined
    ? ""
    : `cat >"$HOME/.t3/userdata/settings.json" <<'SETTINGS'
${service.settings}
SETTINGS
cat >>"$HOME/.t3/service.env" <<'SERVICE_ENV'
${service.serviceEnv}SERVICE_ENV
`
}`,
});
