#!/usr/bin/env bash
set -euo pipefail

# Run the fetch step with the read token, and the build step without it.
source_dir="$RUNNER_TEMP/earlink-src"
requirements=tools/earlink/requirements.txt
repo=https://github.com/Echo-As-Record/EarLink.git
case "$1" in
  fetch)
    if [[ -z "${EARLINK_READ_TOKEN//[[:space:]]/}" ]]; then
      [[ "${EARLINK_REQUIRED:-false}" != true ]] || { echo 'Official builds require EARLINK_READ_TOKEN.' >&2; exit 1; }
      echo 'included=false' >> "$GITHUB_OUTPUT"
      exit 0
    fi
    pin=$(python3 - "$requirements" <<'PY'
import re
import sys
from pathlib import Path

pins = re.findall(r'^earlink-pc @ git\+https://github\.com/Echo-As-Record/EarLink\.git@([0-9a-f]{40})#subdirectory=examples/pc$',
                  Path(sys.argv[1]).read_text(encoding='utf-8'), re.MULTILINE)
if len(pins) != 1:
    raise SystemExit('Expected exactly one EarLink commit pin.')
print(pins[0])
PY
    )
    mkdir "$source_dir"
    trap 'rm -rf -- "$source_dir/.git"' EXIT
    git -C "$source_dir" init --quiet
    basic=$(printf 'x-access-token:%s' "$EARLINK_READ_TOKEN" | base64 | tr -d '\r\n')
    unset EARLINK_READ_TOKEN
    printf '::add-mask::%s\n' "$basic"
    GIT_CONFIG_COUNT=3 \
      GIT_CONFIG_KEY_0="http.$repo.extraHeader" GIT_CONFIG_VALUE_0="Authorization: Basic $basic" \
      GIT_CONFIG_KEY_1=credential.helper GIT_CONFIG_VALUE_1='' \
      GIT_CONFIG_KEY_2=http.followRedirects GIT_CONFIG_VALUE_2=false GIT_TERMINAL_PROMPT=0 \
      git -C "$source_dir" fetch --quiet --no-tags --depth=1 "$repo" "$pin"
    unset basic
    git -C "$source_dir" checkout --quiet --detach "$pin"
    [[ $(git -C "$source_dir" rev-parse HEAD) == "$pin" ]]
    printf 'EARLINK_COMMIT=%s\n' "$pin" >> "$GITHUB_ENV"
    echo 'included=true' >> "$GITHUB_OUTPUT"
    ;;
  build)
    trap 'rm -rf -- "$source_dir"' EXIT
    build_requirements="$RUNNER_TEMP/earlink-build-requirements.txt"
    python3 - "$requirements" "$build_requirements" <<'PY'
import os
import re
import sys
from pathlib import Path

pin = f'earlink-pc @ git+https://github.com/Echo-As-Record/EarLink.git@{os.environ["EARLINK_COMMIT"]}#subdirectory=examples/pc'
lines = Path(sys.argv[1]).read_text(encoding='utf-8').splitlines()
if lines.count(pin) != 1:
    raise SystemExit('Expected exactly one matching EarLink pin line.')
name = r'[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9._,\s-]+\])?'
version = r'(?:===|==|!=|~=|<=|>=|<|>)\s*[A-Za-z0-9.*!+_-]+'
dependencies = [line for line in lines if line != pin]
for line in dependencies:
    if not line.strip():
        continue
    if not re.fullmatch(rf'\s*(?:#.*|{name}\s*(?:{version}(?:\s*,\s*{version})*)?)\s*', line):
        raise SystemExit('EarLink requirements may contain only named dependencies besides the pinned source.')
Path(sys.argv[2]).write_text('\n'.join(dependencies) + '\n', encoding='utf-8')
PY
    python3 -m venv tools/earlink/.venv
    tools/earlink/.venv/bin/python -m pip install -r "$build_requirements" "$source_dir/examples/pc" PyInstaller==6.17.0
    npm run build:earlink
    ;;
  *) echo 'Expected fetch or build.' >&2; exit 1 ;;
esac
