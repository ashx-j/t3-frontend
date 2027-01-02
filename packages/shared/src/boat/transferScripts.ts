export const plainFolderExcluded =
  // oxlint-disable-next-line no-useless-escape -- macOS awk needs escaped slashes inside character classes.
  /(^|\/)(\.git[. ]*|git~[0-9]+[. ]*|\.env[^\/]*|node_modules|\.ssh|\.aws|\.gnupg|\.kube|\.docker\/config\.json|\.npmrc|\.netrc|_netrc|\.git-credentials|[^\/]*\.(pem|key|p12|pfx)|id_(rsa|dsa|ecdsa|ed25519|ed448|xmss)[^\/]*)(\/|$)/i;
export const plainFolderList = [
  "ls-files",
  "-z",
  "--exclude-standard",
  ...["node_modules/", ".ssh/", ".aws/", ".gnupg/", ".kube/"].map((name) => `--exclude=${name}`),
];
export const plainFolderCheck = ["check-ignore", "--no-index", "-z", "--stdin"];
// T3's checkpoints can exist even before the first commit.
export const plainFolderHistory = ["rev-list", "-1", "--exclude=refs/t3/*", "--all"];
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
limit() {
  vm ls-remote --exit-code "$T3B_URL/limit" 'refs/t3b-limit/*' refs/t3b-full-history >"$tmp/limit"
}
check_repository() {
  [ -n "$T3B_REPOSITORY" ] || return 0
  remote=$(git remote get-url -- "$T3B_REMOTE" 2>/dev/null) || refuse other-repository
  case "$remote" in *'
'*) refuse other-repository ;; esac
  repo=$(printf '%s\n' "$remote" | tr '[:upper:]' '[:lower:]' |
    sed -nE 's#^((https?|ssh|git)://([^/@]+@)?|git@)(ssh\.)?github\.com(:[0-9]+)?[:/]([^/]+/[^/]+)/?$#\6#p')
  if [ -z "$repo" ]; then
    # Match the project resolver's SSH aliases without opening a connection.
    resolved=$(printf '%s\n' "$remote" |
      sed -nE 's#^(ssh://)?(([[:alnum:]_][[:alnum:]_.-]*@)?[[:alnum:]][[:alnum:]._-]*)(:[0-9]+)?[:/]([^/]+/[^/]+)/?$#\2/\5#p')
    [ -n "$resolved" ] || refuse other-repository
    target=$(printf '%s\n' "$resolved" | cut -d/ -f1)
    host=$(ssh -G "$target" 2>/dev/null | tr -d '\r' | awk '$1=="hostname" {print tolower($2); exit}')
    case "$host" in github.com|ssh.github.com) ;; *) refuse other-repository ;; esac
    repo=$(printf '%s\n' "$resolved" | cut -d/ -f2- | tr '[:upper:]' '[:lower:]')
  fi
  repo=$(printf '%s\n' "$repo" | sed 's/\.git$//')
  [ "$repo" = "$T3B_REPOSITORY" ] || refuse other-repository
}
github_branch() {
  prefix_ref=refs/remotes/$T3B_REMOTE/
  if [ -z "$branch" ]; then
    target=$(git symbolic-ref -q "$prefix_ref"HEAD) || refuse github-base
    branch=$(printf '%s\n' "$target" | awk -v ref="$prefix_ref" 'index($0,ref)==1 {print substr($0,length(ref)+1)}')
    [ -n "$branch" ] || refuse github-base
  fi
  git check-ref-format "$prefix_ref$branch" || refuse github-base
  start=$(git rev-parse --verify -q "$prefix_ref$branch^{commit}") || refuse github-base
  head=$start
  files=0
  T3B_GITHUB=0
}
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
stayed() {
  echo "stayed=$(wc -l <"$tmp/stayed")"
  if [ -f "$tmp/history" ]; then head -n 5 "$tmp/history"; fi
  cat "$tmp/stayed"
}
nothing() {
  if [ -n "$T3B_REPOSITORY" ]; then again limit; fi
  if [ -s "$tmp/limit" ] && grep -q '[[:space:]]refs/t3b-full-history$' "$tmp/limit"; then
    github_branch
    return
  fi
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
  check_repository
  borrow
  branch=$(git symbolic-ref -q HEAD | sed 's|^refs/heads/||')
  if [ "$T3B_BRANCH_ONLY" = 1 ]; then
    branch=$T3B_BASE
    github_branch
  elif [ -n "$T3B_BASE" ] && [ "$T3B_BASE" != "$branch" ]; then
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
  [ -z "$T3B_REPOSITORY" ] && [ "$T3B_BRANCH_ONLY" = 0 ] || refuse other-repository
  [ -z "$T3B_BASE" ] || refuse base
  files=1
  echo '${plainFolderAttributes}' >"$g/info/attributes"
  export GIT_DIR="$g" GIT_WORK_TREE="$(pwd -W 2>/dev/null || pwd)"
  git config core.bare false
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
folder_git() {
  meta=.git
  if [ -z "$dir" ] && [ ! -e .git ]; then meta=$g; fi
  GIT_INDEX_FILE="$tmp/empty-index" source_git -C "./$dir" --git-dir="$meta" --work-tree=. "$@"
}
folder_paths() {
  : >"$tmp/paths"
  : >"$tmp/excluded"
  : >"$tmp/ancestors"
  printf '\n' >"$tmp/queue"
  while IFS= read -r dir; do
    if ! folder_git ${plainFolderList.join(" ")} -o >"$tmp/files" 2>"$tmp/err"; then
      [ -n "$dir" ] || refuse unreadable
      printf 'nested=%s\n' "$dir" >>"$tmp/stayed"
      continue
    fi
    if grep -q '^warning: could not open directory' "$tmp/err"; then refuse unreadable; fi
    folder_git ${plainFolderList.join(" ")} -oi --directory >"$tmp/ignored" || refuse unreadable
    LC_ALL=C tr '\012\000' '\001\012' <"$tmp/files" >"$tmp/list"
    LC_ALL=C tr '\012\000' '\001\012' <"$tmp/ignored" >"$tmp/skip"
    # Git walks through broken repositories as ordinary directories. Check each parent once.
    LC_ALL=C awk '
      /[[:cntrl:]]/ {exit 1}
      {p=$0; while(sub(/[^\/]+\/?$/, "", p) && p!="" && !seen[p]++) print p}
    ' "$tmp/list" "$tmp/skip" >"$tmp/parents" || refuse invalid-name
    while IFS= read -r parent; do
      marker=./$dir$parent.git
      if [ -e "$marker" ] || [ -L "$marker" ]; then printf '%s\n' "$parent"; fi
    done <"$tmp/parents" >"$tmp/broken"
    if [ -n "$dir" ]; then
      printf 'history=%s\n' "$dir" >>"$tmp/history"
    elif [ -e .git ] && [ -n "$(folder_git '${plainFolderHistory.join("' '")}')" ]; then
      echo 'history=.' >>"$tmp/history"
    fi
    LC_ALL=C prefix="$dir" awk -v tmp="$tmp" '
      BEGIN {prefix=ENVIRON["prefix"]}
      FILENAME==ARGV[1] {parent[$0]=1; next}
      FILENAME==ARGV[2] {broken=bad[$0]=1; print "nested=" prefix $0 >> (tmp "/stayed"); next}
      broken {
        p=$0
        while(sub(/[^\/]+\/?$/, "", p) && p!="") if(p in bad) next
      }
      {file=prefix $0}
      FILENAME==ARGV[4] {if(!($0 in parent)) print "ignored=" file >> (tmp "/excluded"); next}
      tolower(file) ~ /${plainFolderExcluded.source}/ {print "secret=" file >> (tmp "/excluded"); next}
      /\/$/ {
        if(!children++) print prefix >> (tmp "/ancestors")
        print file >> (tmp "/queue")
        next
      }
      {print file >> (tmp "/paths")}
    ' "$tmp/parents" "$tmp/broken" "$tmp/list" "$tmp/skip"
  done <"$tmp/queue"
  # Git stops listing at a repository boundary. Check the files beyond it against each parent too.
  while IFS= read -r dir; do
    prefix="$dir" awk 'BEGIN {p=ENVIRON["prefix"]} index($0,p)==1 {print "./" substr($0,length(p)+1)}' "$tmp/paths" >"$tmp/relative"
    tr '\n' '\0' <"$tmp/relative" >"$tmp/input"
    folder_git ${plainFolderCheck.join(" ")} <"$tmp/input" >"$tmp/ignored" || [ "$?" = 1 ] || refuse unreadable
    [ -s "$tmp/ignored" ] || continue
    tr '\0' '\n' <"$tmp/ignored" >"$tmp/skip"
    prefix="$dir" awk -v report="$tmp/excluded" '
      FILENAME==ARGV[1] {skip[ENVIRON["prefix"] substr($0,3)]=1; next}
      $0 in skip {print "ignored=" $0 >>report; next}
      {print}
    ' "$tmp/skip" "$tmp/paths" >"$tmp/kept"
    mv "$tmp/kept" "$tmp/paths"
  done <"$tmp/ancestors"
  cat "$tmp/excluded" >>"$tmp/stayed"
}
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
  if [ "$kind" = folder ]; then
    folder_paths
  else
    [ ! -f "$(git rev-parse --git-path MERGE_HEAD)" ] && [ -z "$(source_git ls-files -u)" ] || refuse conflicts
    inspect status --porcelain=v2 --no-renames -uall --ignored=matching --ignore-submodules=none >"$tmp/changes"
    sed -E 's/^1 [^ ]+ S[^ ]+ ([^ ]+ ){5}/S /; s/^1 ([^ ]+ ){7}/1 /' "$tmp/changes" >"$tmp/status"
    if grep -q '^.."' "$tmp/status"; then refuse invalid-name; fi
    if [ "$(git config --type=bool core.ignorecase || :)" = true ]; then
      source_git ls-files >"$tmp/index-files"
      awk '{k=tolower($0); n[k]++; p[k]=p[k] "case=" $0 "\n"}
        END {for(k in n) if(n[k]>1) printf "%s",p[k]}' "$tmp/index-files" >"$tmp/stayed"
    fi
    awk -v report="$tmp/stayed" '
      {file=substr($0,3); p=tolower(file)}
      /^! / {print "ignored=" file >>report; next}
      /^S / || /\/$/ {print "nested=" file >>report; next}
      p ~ /(^|\/)\.env(\.[^\/]*)?(\/|$)/ {print "secret=" file >>report; next}
      {print file}
    ' "$tmp/status" >"$tmp/paths"
  fi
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
  if [ "$kind" = repo ]; then
    source_git check-attr --stdin filter <"$tmp/paths" | sed -n 's/^\(.*\): filter: lfs$/lfs=\1/p' >>"$tmp/stayed"
  fi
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
    tr '\n' '\0' <"$tmp/paths" >"$tmp/index-paths"
    for attempt in 1 2; do
      inspect update-index --add -z --stdin <"$tmp/index-paths"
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
set -- --not --remotes="$T3B_REMOTE"
if [ -n "$T3B_REPOSITORY" ]; then
  [ -s "$tmp/limit" ] || again limit
  if grep -q '[[:space:]]refs/t3b-full-history$' "$tmp/limit"; then
    set --
    T3B_GITHUB=0
  fi
fi
bytes=$(GIT_OBJECT_DIRECTORY="$g/objects" git rev-list --disk-usage --objects "$head" "$@") || refuse missing-object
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
[ -s "$tmp/limit" ] || again limit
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
again download || {
  if grep -qi 'no space left on device' "$tmp/network"; then refuse no-space; fi
  if [ "$T3B_MODE" = branch ]; then ! is_partial || refuse partial-clone; refuse failed; fi
  refuse invalid-result
}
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
needed=$(weigh refs/t3b/result $((before + most))) || over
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
fi
`;

export const takeFolderScript = String.raw`
if [ "$T3B_MODE" = folder ]; then
  case "$T3B_NAME" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9_-]*) refuse invalid-name ;; esac
  if [ "$T3B_HOME" = 1 ]; then cd "$HOME"; else cd "./${"${GIT_PREFIX-}"}.."; fi
  parent=$(pwd -P)
  if command -v cygpath >/dev/null 2>&1; then parent=$(cygpath -am .); fi
  folder=$parent/$T3B_NAME
  [ ! -e "$folder" ] && [ ! -L "$folder" ] || refuse folder-exists
  available=$(space "$parent")
  [ "$needed" -lt $((available - available / 10)) ] || refuse no-space
  windows=0
  if command -v cygpath >/dev/null 2>&1; then windows=1; fi
  vm ls-tree -rtzl refs/t3b/result >"$tmp/tree" || refuse invalid-result
  # Preserve quotes and backslashes. Map embedded newlines to another forbidden control character.
  tr '\012\000' '\001\012' <"$tmp/tree" >"$tmp/names" || refuse no-space
  LC_ALL=C awk -F '\t' -v windows="$windows" '
    NF!=2 || $2 ~ /[[:cntrl:]]|(^|\/)\.\.?($|\/)|^\/|\/\// {exit 1}
    {
      split($1,info,/ +/)
      mode=info[1]
      if (mode !~ /^(100644|100755|040000|120000)$/) exit 1
      p=tolower($2)
      if (mode!="040000") sub(/\.envrc$/, "envrc", p)
      if (p ~ /${plainFolderExcluded.source}/) exit 1
      if (windows && (p ~ /[<>:"\\|?*]|[. ](\/|$)/ ||
          p ~ /(^|\/)(con|prn|aux|nul|conin\$|conout\$|(com|lpt)([1-9]|¹|²|³)) *(\.|\/|$)/)) mode=(mode=="040000" ? "skip-dir" : "skip")
      if (mode=="120000" && info[4]>4096) mode="skip"
      print mode "\t" info[3] "\t" $2
    }
  ' "$tmp/names" >"$tmp/entries" || refuse invalid-name
  partial=$(mktemp -d "$parent/.t3b-partial-XXXXXX") || refuse folder-write
  stage=$partial/$T3B_NAME
  mkdir "$stage" || refuse folder-write
  : >"$tmp/skipped"
  : >"$tmp/links"
  skip() { printf '%s\n' "$file" >>"$tmp/skipped"; }
  write_error() {
    if grep -qi 'no space left on device' "$tmp/err"; then refuse no-space; fi
    if grep -Eqi 'file name too long|filename too long|invalid argument|illegal byte sequence' "$tmp/err"; then return; fi
    refuse folder-write
  }
  # Reserve names on the destination disk before checkout. Never combine colliding directories.
  blocked=
  tab=$(printf '\t')
  while IFS="$tab" read -r mode oid file; do
    if [ -n "$blocked" ]; then
      case "$file" in "$blocked"/*) [ "$mode" = 040000 ] || [ "$mode" = skip-dir ] || skip; continue ;; esac
      blocked=
    fi
    dest=$stage/$file
    if [ "$mode" = skip-dir ]; then
      blocked=$file
    elif [ "$mode" = skip ] || [ -e "$dest" ]; then
      if [ "$mode" = 040000 ]; then blocked=$file; else skip; fi
    elif [ "$mode" = 040000 ]; then
      mkdir "$dest" 2>"$tmp/err" || { write_error; blocked=$file; }
    elif ! printf '' 2>"$tmp/err" >"$dest"; then
      write_error
      skip
    elif [ "$mode" = 120000 ]; then
      printf '%s\t%s\n' "$oid" "$file" >>"$tmp/links"
    else
      printf '%s %s\t%s\0' "$mode" "$oid" "$file" >&3
    fi
  done <"$tmp/entries" 3>"$tmp/index"
  echo '${plainFolderAttributes}' >"$g/info/attributes"
  extract() {
    vm -c core.protectNTFS="$windows" -c core.protectHFS=true -c core.ignoreCase=false -c core.precomposeUnicode=false --work-tree="$stage" "$@"
  }
  extract update-index -z --index-info <"$tmp/index" || refuse invalid-name
  extract checkout-index --force --all 2>"$tmp/err" || { write_error; refuse invalid-name; }
  # A parent step after any other component could walk up from a link to a shallower directory.
  safe_link() {
    case "$target" in ''|/*|*\\*|[A-Za-z]:*) return 1 ;; esac
    left=$file
    rest=$target/
    while [ "${"${rest#../}"}" != "$rest" ]; do
      case "$left" in */*) left=${"${left#*/}"} ;; *) return 1 ;; esac
      rest=${"${rest#../}"}
    done
    case "/$rest" in */../*) return 1 ;; esac
  }
  while IFS="$tab" read -r oid file; do
    dest=$stage/$file
    rm "$dest"
    vm cat-file blob "$oid" >"$tmp/link" || refuse invalid-result
    target=$(LC_ALL=C tr -d '[:cntrl:]' <"$tmp/link")
    if ! printf %s "$target" | cmp -s - "$tmp/link" || ! safe_link; then skip; continue; fi
    MSYS=winsymlinks:nativestrict ln -s -- "$target" "$dest" 2>"$tmp/err" || {
      if grep -qi 'no space left on device' "$tmp/err"; then refuse no-space; fi
      skip
      continue
    }
    if [ ! -L "$dest" ]; then rm -rf "$dest"; skip; fi
  done <"$tmp/links"
  skipped=$(awk 'END {print NR}' "$tmp/skipped")
  paths=$(head -n 5 "$tmp/skipped" | head -c 1500 | od -An -v -tx1 | tr -d ' \t\n')
  mv -n "$stage" "$parent/" || refuse folder-write
  [ ! -d "$stage" ] || refuse folder-exists
  printf 'T3B:folder:%s:%s:%s!\n' "$skipped" "$paths" "$(printf %s "$folder" | od -An -v -tx1 | tr -d ' \t\n')"
fi
`;
