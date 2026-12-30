export const plainFolderAttributes = "* -text -eol -filter -ident -working-tree-encoding";

export const commonScript = String.raw`
set -eu
exec </dev/null
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY
export GIT_TERMINAL_PROMPT=0 GIT_ASKPASS= SSH_ASKPASS= GCM_INTERACTIVE=never GIT_LFS_SKIP_SMUDGE=1 GIT_LFS_SKIP_PUSH=1
export GIT_NO_LAZY_FETCH=1 GIT_OPTIONAL_LOCKS=0 GIT_ASK_YESNO=false LC_ALL=C.UTF-8
export GIT_AUTHOR_NAME='T3 Code' GIT_AUTHOR_EMAIL=t3code@localhost GIT_COMMITTER_NAME='T3 Code' GIT_COMMITTER_EMAIL=t3code@localhost

if command -v cygpath >/dev/null 2>&1; then
  export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
fi
printf '\nT3B:started!\n'
tmp=
partial=
child=
g=/nonexistent
vm() { GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git --git-dir="$g" "$@"; }
halt() {
  if [ -n "$child" ]; then
    # A server can choose the old protocol, where the helpers download and go on without Git. Windows ends them with it.
    kill "$child" $(ps -A -o pid= -o ppid= 2>/dev/null | awk -v top="$child" '
      {up[$1]=$2}
      END {for(id in up) {n=0; for(at=id; at in up && at!=top && n<99; n++) at=up[at]; if(at==top && id!=top) print id}}') 2>/dev/null || :
    wait "$child" 2>/dev/null || :
    child=
  fi
}
cleanup() {
  code=$?
  # The starter kills the script a second after it asks it to end.
  trap '' HUP INT TERM
  trap - EXIT
  halt
  if [ -n "$partial" ]; then rm -rf "$partial"; fi
  # A stopped helper can still write its last file.
  for pause in 0 1 1 2 2; do
    [ -n "$tmp" ] && [ -d "$tmp" ] || break
    sleep "$pause"
    rm -rf "$tmp" 2>/dev/null || :
  done
  if [ "$T3B_MODE" = branch ] || [ "$T3B_MODE" = folder ]; then
    # Without its folder, Git reads no settings of the checkout, which can hold a header for another host.
    vm -c http.followRedirects=false -c http.lowSpeedTime=5 -c http.lowSpeedLimit=1 ls-remote "$T3B_URL/done" >/dev/null 2>&1 || :
  fi
  printf '\nT3B:end:%s!\n' "$code"
}
trap cleanup EXIT
trap 'trap "" HUP INT TERM; exit 130' HUP INT TERM
space() { df -Pk "$1" | awk 'END {printf "%.0f\n",$4 * 1024}'; }
if [ -n "$T3B_TMP" ]; then
  best=$(space "$T3B_TMP")
  tmp=$T3B_TMP/work
else
  best=0
  for disk in "$HOME" /var/tmp; do
    [ -d "$disk" ] && [ -w "$disk" ] || continue
    if [ "$disk" != "$HOME" ] && command -v cygpath >/dev/null 2>&1; then continue; fi
    if [ -f /proc/mounts ]; then
      case "$(stat -f -c %T "$disk" 2>/dev/null || :)" in tmpfs|ramfs) continue ;; esac
    fi
    available=$(space "$disk")
    if [ "$available" -gt "$best" ]; then best=$available; target=$disk; fi
  done
  [ "$best" -gt 1048576 ] || { echo 'T3B:refused:no-space!'; exit 1; }
  tmp=$(mktemp -d "$target/t3b-XXXXXX")
fi
if command -v cygpath >/dev/null 2>&1; then native=$(cygpath -m "$tmp"); tmp=$native; fi
g=$tmp/g
git init -q --bare --object-format=sha1 --template= "$g"
mkdir -p "$g/info" "$g/objects/info"
cat >>"$g/config" <<'CONFIG'
[core]
  hooksPath = /dev/null
  longpaths = true
  autocrlf = false
  bigFileThreshold = 32m
[transfer]
  fsckObjects = true
[fetch]
  fsckObjects = true
  recurseSubmodules = false
  unpackLimit = 1
[submodule]
  recurse = false
[http]
  followRedirects = false
  lowSpeedLimit = 1
  lowSpeedTime = 60
[pack]
  window = 0
  compression = 1
CONFIG
is_partial() { git config --get-regexp '^(remote\..*\.promisor|extensions\.partialclone)$' >/dev/null; }
borrow() {
  [ "$(git rev-parse --show-object-format)" = sha1 ] || refuse object-format
  if is_partial; then
    # Older Git ignores GIT_NO_LAZY_FETCH.
    git --no-lazy-fetch version >/dev/null 2>&1 || refuse partial-clone
  fi
  git rev-parse --path-format=absolute --git-path objects >"$g/objects/info/alternates"
  shallow=$(git rev-parse --path-format=absolute --git-path shallow)
  [ ! -f "$shallow" ] || cp "$shallow" "$g/shallow"
}
missing='^fatal: (unable to read [0-9a-f]{40}|bad (tree |blob |commit )?object|missing (blob|tree|commit)|did not receive expected object)'
deadline=0
again() {
  if [ "$deadline" = 0 ]; then deadline=$(($(date +%s) + 600)); fi
  until "$@" 2>"$tmp/network"; do
    if [ "$T3B_MODE" = branch ] || [ "$T3B_MODE" = folder ]; then
      if grep -Eiq 'not found|error: 404' "$tmp/network"; then refuse route-missing; fi
    fi
    if grep -Eq "$missing" "$tmp/network"; then return 1; fi
    if grep -Eiq 'remote rejected|unpacker error|exceeds maximum|HTTP 413|error: 413' "$tmp/network"; then return 1; fi
    grep -Eiq 'not found|HTTP (408|429|5..)|error: (408|429|5..)|curl [0-9]|connect|resolve host|timed out|unexpected disconnect|hung up|early EOF' "$tmp/network" || return 1
    [ "$(date +%s)" -lt "$deadline" ] || { echo 'T3B:network!'; exit 1; }
    sleep 3
  done
}
`;

export const sendScript = String.raw`
push() {
  again vm -c http.lowSpeedTime=120 push --no-recurse-submodules -q --force "$@" && return
  [ -n "$max" ] || return 1
  if grep -Eiq 'exceeds maximum|HTTP 413|error: 413' "$tmp/network"; then
    ceiling=$(sed -nE 's/.*exceeds maximum allowed size \(([0-9]{1,16}) bytes\).*/\1/p' "$tmp/network")
    case "$ceiling" in ''|*[!0-9]*) ;; *) max=$ceiling ;; esac
    refuse too-large "bytes=$bytes" "maxBytes=$max"
  fi
  if grep -Eq "$missing" "$tmp/network"; then refuse missing-object; fi
  refuse rejected
}
answer() {
  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY
  max=
  id=$(vm hash-object -w --stdin)
  push "$T3B_URL" "$id:refs/t3b/answer"
}
refuse() {
  echo "T3B:refused:$1!" >&2
  if [ "$T3B_MODE" = send ]; then
    {
      echo "refused=$1"
      if [ "$1" = unreadable ] && [ -f "$tmp/err" ]; then
        sed -n "s/^error: open(\"\(.*\)\"): .*/path=\1/p; s/^warning: could not open directory '\(.*\)': .*/path=\1/p" "$tmp/err"
      fi
      shift
      for line in "$@"; do echo "$line"; done
    } | answer
  fi
  exit 1
}
on_github() { [ "$T3B_GITHUB" = 1 ] && git show-ref --verify -q "refs/remotes/$T3B_REMOTE/$branch"; }
stayed() { echo "stayed=$(wc -l <"$tmp/stayed")"; cat "$tmp/stayed"; }
nothing() {
  { printf 'nothing\nbranch=%s\n' "$branch"; stayed; } | answer
  exit 0
}
: >"$tmp/stayed"
branch= start= prefix=
files=$T3B_FILES
if [ "$T3B_PLAIN" = 1 ]; then
  # The terminal starts in the project, even when the thread's own folder is gone.
  if [ -z "$T3B_FOLDER" ]; then
    mkdir "$tmp/empty"
    cd "$tmp/empty"
  elif [ -L "$T3B_FOLDER" ]; then
    refuse unreadable
  elif ! cd "$T3B_FOLDER" 2>/dev/null; then
    [ ! -e "$T3B_FOLDER" ] && [ -x "$(dirname "$T3B_FOLDER")" ] || refuse unreadable
    mkdir "$tmp/empty"
    cd "$tmp/empty"
  fi
fi
if [ "$T3B_PLAIN" != 1 ] && git rev-parse --git-dir >/dev/null 2>&1; then
  kind=repo
  prefix=$GIT_PREFIX
  case "$prefix" in *'
'*) refuse invalid-name ;; esac
  borrow
  branch=$(git symbolic-ref -q HEAD | sed 's|^refs/heads/||')
  if [ -n "$T3B_BASE" ] && [ "$T3B_BASE" != "$branch" ]; then
    branch=$T3B_BASE
    ref=refs/heads/$branch
    git check-ref-format "$ref" || refuse base
    if ! start=$(git rev-parse --verify "$ref"); then
      if on_github; then nothing; fi
      [ "$T3B_GITHUB" = 0 ] || refuse base
      start=$(git rev-parse --verify "refs/remotes/$T3B_REMOTE/$branch^{commit}") || refuse base
    fi
    work=$(git for-each-ref --format='%(refname) %(worktreepath)' "$ref" |
      awk -v ref="$ref" '$1==ref {print substr($0,length(ref)+2)}')
    if [ -d "$work" ]; then cd "$work"; else files=0; fi
  else
    start=$(git rev-parse --verify -q HEAD || :)
    [ -n "$start" ] || [ "$files" = 1 ] || refuse no-commit
  fi
else
  kind=folder
  [ -z "$T3B_BASE" ] || refuse base
  files=1
  if [ -e .git ]; then
    exclude=$(git rev-parse --git-path info/exclude) || refuse unreadable
    if [ -f "$exclude" ]; then cat "$exclude" >"$g/info/exclude" || refuse unreadable; fi
  fi
  echo '${plainFolderAttributes}' >"$g/info/attributes"
  export GIT_DIR="$g" GIT_WORK_TREE="$(pwd -W 2>/dev/null || pwd)"
  git config core.bare false
  echo >>"$g/info/exclude"
  printf '%s/\n' node_modules .ssh .aws .gnupg .kube >>"$g/info/exclude"
fi
root=$(pwd -P)
case "$(pwd -W 2>/dev/null || pwd -P)" in /|[a-zA-Z]:/) refuse root ;; esac
[ "$(cd .. && pwd -P)" != "$root" ] || refuse root
ancestor=$(cd "$HOME" && pwd -P)
while :; do
  [ ! "$ancestor" -ef . ] || refuse home
  parent=$(dirname "$ancestor")
  [ "$parent" != "$ancestor" ] || break
  ancestor=$parent
done
case "$(cd "$tmp" && pwd -P)/" in "$root/"*) refuse root ;; esac
`;

/** Goes on where `sendScript` ends, because a terminal takes no variable above 8,192 characters. */
export const sendRestScript = String.raw`
head=$start
if [ "$files" = 1 ]; then
  source_git() {
    git -c core.fsmonitor=false -c core.longpaths=true -c core.splitIndex=false -c core.looseCompression=0 \
      -c lfs.storage="$tmp/lfs" -c core.safecrlf=false -c core.quotePath=false -c core.hooksPath=/dev/null "$@"
  }
  inspect() {
    source_git "$@" 2>"$tmp/err" || {
      if grep -q 'No space left on device' "$tmp/err"; then refuse no-space; fi
      refuse unreadable
    }
    if grep -q '^warning: could not open directory' "$tmp/err"; then refuse unreadable; fi
  }
  [ ! -f "$(git rev-parse --git-path MERGE_HEAD)" ] && [ -z "$(source_git ls-files -u)" ] || refuse conflicts
  inspect status --porcelain=v2 --no-renames -uall --ignored=matching --ignore-submodules=none >"$tmp/changes"
  sed -E 's/^1 [^ ]+ S[^ ]+ ([^ ]+ ){5}/S /; s/^1 ([^ ]+ ){7}/1 /' "$tmp/changes" >"$tmp/status"
  if grep -q '^.."' "$tmp/status"; then refuse invalid-name; fi
  if [ "$(git config --type=bool core.ignorecase || :)" = true ]; then
    source_git ls-files >"$tmp/index-files"
    awk '{k=tolower($0); n[k]++; p[k]=p[k] "case=" $0 "\n"}
      END {for(k in n) if(n[k]>1) printf "%s",p[k]}' "$tmp/index-files" >"$tmp/stayed"
  fi
  awk -v kind="$kind" -v report="$tmp/stayed" '
    {file=substr($0,3); p=tolower(file)}
    /^! / {print "ignored=" file >>report; next}
    /^S / || /\/$/ {print "nested=" file >>report; next}
    p ~ /(^|\/)\.env(\.[^\/]*)?(\/|$)/ ||
    kind=="folder" && p ~ /(^|\/)(\.git|\.env[^\/]*|node_modules|\.ssh|\.aws|\.gnupg|\.kube|\.docker\/config\.json|\.npmrc|\.netrc|_netrc|\.git-credentials|[^\/]*\.(pem|key|p12|pfx)|id_(rsa|dsa|ecdsa|ed25519|ed448|xmss)[^\/]*)(\/|$)/ {print "secret=" file >>report; next}
    {print file}
  ' "$tmp/status" >"$tmp/paths"
  if [ "$T3B_MODE" = count ]; then
    if [ -n "$T3B_TMP" ]; then
      stayed >"$tmp/report"
      { head -c 8192 "$tmp/report"; printf '\n'; } | sed '$d'
    fi
    if [ ! -s "$tmp/paths" ]; then echo 'T3B:count:0:0!'; exit 0; fi
    sed 's|^|./|' "$tmp/paths" | tr '\n' '\0' | xargs -0 ls -ldn >"$tmp/stat" || refuse unreadable
    awk '{n++; bytes+=$5} END {printf "\nT3B:count:%d:%.0f!\n",n,bytes}' "$tmp/stat"
    exit 0
  fi
  source_git check-attr --stdin filter <"$tmp/paths" | sed -n 's/^\(.*\): filter: lfs$/lfs=\1/p' >>"$tmp/stayed"
  # Deleted paths cost no space. Git checks readability when adding the files.
  sed 's|^|./|' "$tmp/paths" | tr '\n' '\0' | xargs -0 ls -ldn >"$tmp/stat" 2>/dev/null || :
  need=$(awk '{n+=$5+4096} END {printf "%.0f",n}' "$tmp/stat")
  [ "$need" -lt "$(space "$tmp")" ] || refuse no-space
  own=$(git rev-parse --git-path index)
  export GIT_INDEX_FILE="$tmp/index" GIT_OBJECT_DIRECTORY="$g/objects"
  if [ -f "$own" ]; then
    cp "$own" "$tmp/index"
    # Keep Git from trusting timestamps that were still ambiguous in the original index.
    touch -r "$own" -d '-1 second' "$tmp/index" 2>/dev/null ||
      touch -t "$(date -r "$own" -v-1S +%Y%m%d%H%M.%S)" "$tmp/index"
  fi
  if [ "$kind" = folder ]; then
    for attempt in 1 2; do
      inspect update-index --add --stdin <"$tmp/paths"
      source_git diff-files --quiet && break
      [ "$?" = 1 ] || refuse unreadable
      [ "$attempt" = 1 ] || refuse changing
      rm "$GIT_INDEX_FILE"
    done
  else
    {
      printf ':(top,glob,icase)**/%s\n' '.env' '.env.*' '.env/**' '.env.*/**'
      sed -n 's/^S /:(top,literal)/p' "$tmp/status"
    } >"$tmp/restore"
    {
      echo :/
      sed -n 's/^:(top,glob/:(top,exclude,glob/p' "$tmp/restore"
      sed -nE 's/^(nested|case)=/:(top,exclude,literal)/p' "$tmp/stayed"
    } >"$tmp/spec"
    sparse=
    if git add -h 2>&1 | grep -q sparse; then sparse=--sparse; fi
    inspect add --all $sparse --pathspec-from-file="$tmp/spec"
    base=$start
    [ -n "$base" ] || base=$(source_git mktree </dev/null)
    source_git reset -q "$base" --pathspec-from-file="$tmp/restore"
  fi
  tree=$(source_git write-tree)
  commit() {
    GIT_AUTHOR_DATE='1000000000 +0000' GIT_COMMITTER_DATE='1000000000 +0000' source_git commit-tree "$@"
  }
  if [ -z "$start" ]; then
    if [ "$kind" = repo ]; then kind=unborn; fi
    start=$(commit "$tree" -m 'Project files')
    head=$start
  elif [ "$tree" != "$(git rev-parse "$start^{tree}")" ]; then
    head=$(commit "$tree" -p "$start" -m 'Uncommitted changes')
  fi
fi
# Commits that are only on another branch of GitHub's count as missing.
if [ "$kind" = repo ] && [ -n "$branch" ] && [ "$head" = "$start" ] && on_github &&
  git merge-base --is-ancestor "$start" "refs/remotes/$T3B_REMOTE/$branch"; then nothing; fi
commits=0
if [ "$kind" = repo ]; then
  commits=$(GIT_OBJECT_DIRECTORY="$g/objects" git rev-list --count "$start" --not --remotes="$T3B_REMOTE") || refuse missing-object
fi
bytes=$(GIT_OBJECT_DIRECTORY="$g/objects" git rev-list --disk-usage --objects "$head" --not --remotes="$T3B_REMOTE") || refuse missing-object
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY
if [ "$kind" = repo ] && { [ "$T3B_GITHUB" != 1 ] || ! git for-each-ref --count=1 --format='%(refname)' "refs/remotes/$T3B_REMOTE" | grep -q .; }; then
  vm -c core.quotePath=false diff --name-only --no-ext-diff --no-textconv -G'^oid sha256:[0-9a-f]{64}$' 4b825dc642cb6eb9a060e54bf8d69288fbee4904 "$head" |
    sed 's/^/lfs=/' >>"$tmp/stayed"
fi
vm update-ref refs/t3b/start "$start"
vm update-ref refs/t3b/head "$head"
{
  printf 'kind=%s\nbranch=%s\nstart=%s\nhead=%s\nprefix=%s\n' "$kind" "$branch" "$start" "$head" "$prefix"
  echo "commits=$commits"
  if [ "$kind" = folder ]; then
    vm ls-tree -rl "$head" | awk '{bytes+=$4} END {printf "files=%d\nfileBytes=%.0f\n",NR,bytes}'
  else
    echo "changes=$(vm diff --name-only --no-renames "$start" "$head" | wc -l)"
  fi
  stayed
} >"$tmp/report"
vm update-ref refs/t3b/report "$(vm hash-object -w "$tmp/report")"
vm update-ref refs/t3b/answer "$(echo done | vm hash-object -w --stdin)"
if [ "$T3B_MODE" = pack ]; then
  if [ -f "$g/objects/info/alternates" ]; then
    vm repack -adq
    rm "$g/objects/info/alternates"
  fi
  vm config core.bare true
  mv "$g" "$T3B_TMP/snapshot.git"
  echo "bytes=$bytes"
  head -c 8192 "$tmp/report"
  exit 0
fi
limit() {
  vm ls-remote --exit-code "$T3B_URL/limit" 'refs/t3b-limit/*' >"$tmp/limit"
}
again limit
max=$(sed -n 's/^[0-9a-f]*[[:space:]]refs\/t3b-limit\/\([0-9][0-9]*\)$/\1/p' "$tmp/limit")
case "$max" in ''|*[!0-9]*|?????????????????*) refuse invalid-limit ;; esac
[ "$bytes" -le "$max" ] || refuse too-large "bytes=$bytes" "maxBytes=$max"
push "$T3B_URL" refs/t3b/start
push "$T3B_URL" refs/t3b/head
if [ -f "$g/shallow" ]; then
  push "$T3B_URL" refs/t3b/answer
  push "$T3B_URL" refs/t3b/report
else
  push --atomic "$T3B_URL" refs/t3b/answer refs/t3b/report
fi
`;

export const takeScript = String.raw`
refuse() { echo "T3B:refused:$1!"; exit 1; }
over() { if [ "$T3B_MODE" = branch ]; then refuse checkout-behind; else refuse invalid-result; fi; }
# The VM's own number, with room for what this checkout lacks of GitHub's newer commits.
most=$((T3B_BYTES + T3B_BYTES / 10 + 67108864))
[ "$best" -gt "$T3B_BYTES" ] || refuse no-space
if [ "$T3B_MODE" = branch ]; then
  borrow
  if [ -n "$T3B_UNBORN" ]; then
    [ "$T3B_UNBORN" -ef "./$GIT_PREFIX" ] || refuse other-repository
  elif [ -n "$T3B_BASE" ]; then
    git cat-file -e "$T3B_BASE^{commit}" 2>/dev/null || refuse other-repository
  fi
  ref="refs/heads/$T3B_NAME"
  git check-ref-format "$ref" || refuse invalid-name
  git for-each-ref --format='create refs/have/%(objectname) %(objectname)' refs/heads refs/remotes |
    sort -u | vm update-ref --stdin
fi
fits() {
  [ "$(du -sk "$g/objects" 2>/dev/null | awk '{printf "%.0f\n",$1 * 1024}')" -le "$most" ] || { halt; over; }
  [ "$(space "$tmp")" -gt $((best / 10)) ] || { halt; refuse no-space; }
}
download() {
  rm -f "$g"/objects/pack/tmp_*
  # Not through vm(), whose shell would get the signal in place of Git.
  (
    export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
    exec git --git-dir="$g" fetch -q --no-tags --no-recurse-submodules --no-auto-gc "$T3B_URL" +refs/t3b/result:refs/t3b/result
  ) &
  child=$!
  tick=0
  while kill -0 "$child" 2>/dev/null; do
    fits
    # A quiet download can outlast the terminal's limit on silence.
    tick=$(((tick + 1) % 60))
    if [ "$tick" = 0 ]; then printf '.'; fi
    sleep 1
  done
  code=0
  wait "$child" || code=$?
  child=
  return "$code"
}
again download || { ! is_partial || refuse partial-clone; refuse failed; }
fits
[ "$(vm cat-file -t refs/t3b/result)" = commit ] || refuse invalid-result
# A small download can unpack into any size, or name one folder many times. Stops Git at the limit.
weigh() {
  { vm ls-tree -rtl "$1" && echo complete; } | awk -v most="$2" '
    $0=="complete" {ok=1; next}
    {bytes+=$4+4096}
    bytes>most {exit 1}
    END {if(!ok) exit 1; printf "%.0f\n",bytes}'
}
base=
if [ "$T3B_MODE" = branch ]; then
  vm rev-list --boundary refs/t3b/result --not --glob='refs/have/*' >"$tmp/commits"
  sed -n 's/^-//p' "$tmp/commits" | head -n 100 >"$tmp/bases"
  if [ -s "$tmp/bases" ]; then base=$(xargs git --git-dir="$g" merge-base --independent <"$tmp/bases" | head -n 1); fi
  if [ ! -s "$tmp/commits" ]; then base=refs/t3b/result; fi
  if [ -n "$T3B_BASE" ]; then
    vm merge-base --is-ancestor "$T3B_BASE" refs/t3b/result || refuse invalid-result
    if [ -z "$T3B_UNBORN" ]; then base=$T3B_BASE; fi
  fi
fi
before=0
if [ -n "$base" ]; then before=$(weigh "$base" 9007199254740991); fi
weigh refs/t3b/result $((before + most)) >/dev/null || over
if [ "$T3B_MODE" = branch ]; then
  head=$(vm rev-parse refs/t3b/result)
  found=
  created=0
  # The first entry of a branch's log says what it was made of. The user can have added commits.
  if git cat-file -e "$head" 2>/dev/null; then
    for ref in $(git for-each-ref --format='%(refname)' --contains="$head" refs/heads/t3code/cloud/); do
      if [ "$(git rev-parse "$ref")" = "$head" ] ||
        [ "$(git rev-list --walk-reflogs "$ref" -- 2>/dev/null | tail -n 1)" = "$head" ]; then found=$ref; break; fi
    done
  fi
  if [ -z "$found" ]; then
    git worktree list --porcelain >"$tmp/branches"
    git for-each-ref --format='branch %(refname)' refs/heads >>"$tmp/branches"
    n=1
    found="refs/heads/$T3B_NAME"
    while grep -Fxiq "branch $found" "$tmp/branches"; do
      n=$((n+1))
      [ "$n" -le 100 ] || refuse branch-exists
      found="refs/heads/$T3B_NAME-$n"
    done
    size=$(du -sk "$g/objects" | awk '{printf "%.0f\n",$1 * 1024}')
    [ "$(space "$(git rev-parse --path-format=absolute --git-path objects)")" -gt "$size" ] || refuse no-space
    git -c core.hooksPath=/dev/null -c fetch.fsckObjects=true -c fetch.unpackLimit=1 -c transfer.unpackLimit=1 fetch -q --no-tags --no-recurse-submodules --no-write-fetch-head --no-auto-gc "$g" refs/t3b/result ||
      { ! is_partial || refuse partial-clone; refuse failed; }
    printf 'create %s %s\n' "$found" "$head" |
      git -c core.hooksPath=/dev/null update-ref --create-reflog -m 'cloud thread' --stdin || refuse branch-exists
    created=1
  fi
  # In hex, because a user can rename a branch to anything.
  echo "T3B:branch:$(git for-each-ref --format='%(refname:lstrip=2)' "$found" | tr -d '\n' | od -An -v -tx1 | tr -d ' \t\n'):$created!"
else
  parent=$(cd .. && { pwd -W 2>/dev/null || pwd -P; })
  folder=$parent/$T3B_NAME
  mkdir "$folder" || refuse folder-exists
  partial=$folder
  if [ "$(vm config --type=bool core.ignorecase || :)" = true ]; then
    vm ls-tree -r --name-only refs/t3b/result >"$tmp/names"
    awk '{if (seen[tolower($0)]++) exit 1}' "$tmp/names" || refuse same-name
  fi
  echo '${plainFolderAttributes}' >"$g/info/attributes"
  vm --work-tree="$folder" read-tree refs/t3b/result
  vm --work-tree="$folder" checkout-index --all || refuse invalid-name
  partial=
fi
echo 'T3B:taken!'
`;
