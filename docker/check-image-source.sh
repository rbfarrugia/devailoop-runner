#!/bin/sh
# Fails if the published runner image (or any other image given) holds DevAILoop's source: any .ts file outside
# node_modules, apps/server, apps/web, packages/*/src, or a @devailoop package in node_modules.
# With --tarball it checks a .tar.gz instead, the worker bundle the server image carries, and also
# fails on any claude-agent-sdk package: the bundle never holds Claude Code.
# With --server-dir (or --server, for an image), it checks the published server image instead, which holds the
# source of the server and the web app on purpose, but nothing that must stay private: no apps/licensing, no
# .env, .secrets, .git or .npmrc, no key or token, no Claude Code, and a worker bundle that passes --tarball
# and holds no native (.node) file; --server also checks each layer of the image on its own (--layers).
# See docs/ci-cd.md.
# Usage: docker/check-image-source.sh <image>   (lists the files with `docker create` and
# `docker export`, so nothing in the image is run), or
#        docker/check-image-source.sh --list <file>   (a list of paths, one per line), or
#        docker/check-image-source.sh --tarball <file.tar.gz>, or
#        docker/check-image-source.sh --server <image>   (the server image, exported like <image>), or
#        docker/check-image-source.sh --server-dir <dir>   (its files, laid out as in the image, under app/), or
#        docker/check-image-source.sh --layers <dir>   (an image's `docker save`, unpacked into <dir>).
set -eu

# The server image's rules for paths and contents, applied to a directory laid out as the image (or one of
# its layers) is. Prints what breaks them, one per line, each prefixed with $2.
server_findings() {
  dir="$1"
  prefix="${2:-}"
  found=""
  add() { found="$found
$1"; }
  files="$(mktemp)"
  (cd "$dir" && find . -mindepth 1 \( -type f -o -type l -o -type d \) | sed 's|^\./||') > "$files"
  # Paths. Only the Amazon RDS certificate authorities are kept as .pem files outside node_modules.
  add "$(grep -E '(^|/)apps/licensing(/|$)|(^|/)packages/licensing(/|$)|(^|/)node_modules/(\.pnpm/)?@devailoop[+/]licensing|claude-agent-sdk|opencode-linux-|(^|/)\.env(\.[^/]*)?$|(^|/)\.secrets(/|$)|(^|/)\.git(/|$)' "$files" | head -n 50 || true)"
  add "$(grep -Ev '(^|/)node_modules/' "$files" | grep -E '(^|/)\.npmrc$|\.(pem|key|p12|pfx)$' | grep -Ev '^app/certs/aws-rds-global-bundle\.pem$' | head -n 50 || true)"
  rm -f "$files"
  # Contents: a private key or a registry token in a file of the application (not in a dependency).
  if [ -d "$dir/app" ]; then
    add "$(cd "$dir" && grep -rIlPz -e '-----BEGIN [A-Z ]*PRIVATE KEY-----\s*\\?n?[A-Za-z0-9+/=]{40,}|_authToken=[^$\s]' --exclude-dir=node_modules app | sed 's|$| (a private key or a token)|' | head -n 50 || true)"
  fi
  printf '%s\n' "$found" | sed '/^$/d' | sed "s|^|$prefix|"
}

# The merged files of the server image, and the worker bundle it carries.
check_server_dir() {
  dir="$1"
  found="$(server_findings "$dir")"
  add() { found="$found
$1"; }
  # The worker bundle the server hands to workers is checked as the build checks it.
  bundle="$dir/app/worker-bundle/worker-bundle.tar.gz"
  if [ -f "$bundle" ]; then
    if ! out="$("$0" --tarball "$bundle" 2>&1)"; then
      add "worker-bundle.tar.gz: $(printf '%s' "$out" | tr '\n' ' ')"
    fi
  else
    add "app/worker-bundle/worker-bundle.tar.gz is missing"
  fi
  found="$(printf '%s\n' "$found" | sed '/^$/d' | sort -u)"
  if [ -n "$found" ]; then
    echo "The server image holds something that must stay private, or something it must not carry:" >&2
    echo "$found" >&2
    exit 1
  fi
  echo "Nothing private in the server image."
}

# Every layer of an image saved with `docker save` and unpacked into $1 (either layout: OCI blobs, or
# <id>/layer.tar), against the same rules. A file removed in a later layer is still published in the earlier
# one, so the merged files alone do not show what the image gives away. Whiteouts (.wh.*) are left out: they
# only mark a removal, and what they remove is in a layer below.
check_layers() {
  saved="$1"
  found=""
  layer_dir="$(mktemp -d)"
  layers=0
  for blob in $(find "$saved" -type f | sort); do
    tar -tf "$blob" >/dev/null 2>&1 || continue
    layers=$((layers + 1))
    rm -rf "$layer_dir" && mkdir -p "$layer_dir"
    tar -xf "$blob" -C "$layer_dir" --exclude='.wh.*' --exclude='*/.wh.*' --no-same-owner 2>/dev/null || true
    chmod -R u+rwX "$layer_dir" 2>/dev/null || true
    found="$found
$(server_findings "$layer_dir" "layer ${blob#"$saved"/}: ")"
  done
  rm -rf "$layer_dir"
  if [ "$layers" -eq 0 ]; then
    echo "No layers found in $saved." >&2
    exit 1
  fi
  found="$(printf '%s\n' "$found" | sed '/^$/d' | sort -u)"
  if [ -n "$found" ]; then
    echo "A layer of the server image holds something that must stay private, or something it must not carry:" >&2
    echo "$found" >&2
    exit 1
  fi
  echo "Nothing private in any of the server image's $layers layers."
}

if [ "${1:-}" = "--layers" ]; then
  check_layers "${2:?usage: check-image-source.sh --layers <dir>}"
  exit 0
fi
if [ "${1:-}" = "--server-dir" ]; then
  check_server_dir "${2:?usage: check-image-source.sh --server-dir <dir>}"
  exit 0
fi
if [ "${1:-}" = "--server" ]; then
  image="${2:?usage: check-image-source.sh --server <image>}"
  dir="$(mktemp -d)"
  container="$(docker create "$image")"
  trap 'docker rm -f "$container" >/dev/null; rm -rf "$dir"' EXIT
  # Names that say they hold a secret, in the image's environment, which `docker history` also shows.
  secret_env="$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$image" | grep -Ei '^[^=]*(TOKEN|SECRET|PASSWORD|PRIVATE|CREDENTIAL|API_?KEY)[^=]*=.' || true)"
  if [ -n "$secret_env" ]; then
    echo "The server image sets an environment variable that looks like a secret:" >&2
    echo "$secret_env" | sed 's/=.*/=.../' >&2
    exit 1
  fi
  docker export "$container" | tar -x -C "$dir" --exclude='./proc' --exclude='./sys' --exclude='./dev'
  check_server_dir "$dir"
  rm -rf "$dir" && mkdir -p "$dir/saved"
  docker save "$image" | tar -x -C "$dir/saved"
  check_layers "$dir/saved"
  exit 0
fi

sdk=""
what=image
if [ "${1:-}" = "--list" ]; then
  list="$2"
elif [ "${1:-}" = "--tarball" ]; then
  list="$(mktemp)"
  trap 'rm -f "$list"' EXIT
  tar -tzf "${2:?usage: check-image-source.sh --tarball <file.tar.gz>}" > "$list"
  sdk=1
  what=bundle
else
  image="${1:?usage: check-image-source.sh <image> | --list <file>}"
  list="$(mktemp)"
  container="$(docker create "$image")"
  trap 'docker rm -f "$container" >/dev/null; rm -f "$list"' EXIT
  docker export "$container" | tar -t > "$list"
fi

bad="$(sed 's|^\./||; s|^/||' "$list" | grep -E '(^|/)apps/(server|web)(/|$)|(^|/)packages/[^/]+/src(/|$)|(^|/)node_modules/(\.pnpm/)?@devailoop[+/]|\.ts$' \
  | grep -Ev '(^|/)node_modules/' | head -n 50 || true)"
# .ts outside node_modules is covered above; the next two rules apply inside node_modules.
inside="$(sed 's|^\./||; s|^/||' "$list" | grep -E '(^|/)node_modules/(\.pnpm/)?@devailoop[+/]' | head -n 50 || true)"
if [ -n "$sdk" ]; then
  # A native file ties the bundle to one architecture, and the bundle is served to workers on any.
  inside="$inside
$(sed 's|^\./||; s|^/||' "$list" | grep -E '\.node$' | head -n 50 || true)"
  # Any path naming the SDK or one of its platform packages (`claude-agent-sdk`, `claude-agent-sdk-linux-x64`, `@anthropic-ai+claude-agent-sdk@...`).
  inside="$inside
$(sed 's|^\./||; s|^/||' "$list" | grep -E 'claude-agent-sdk' | head -n 50 || true)"
fi
found="$(printf '%s\n%s\n' "$bad" "$inside" | sed '/^$/d' | sort -u)"

if [ -n "$found" ]; then
  echo "The $what holds DevAILoop source${sdk:+ or the Agent SDK}:" >&2
  echo "$found" >&2
  exit 1
fi
echo "No DevAILoop source in the $what."
