#!/bin/sh
# Tellrun installer and setup launcher for Linux and macOS.
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/chaoyue1998/tellrun/main/install.sh | sh

set -eu

NODE_DIST_BASE="https://nodejs.org/dist/latest-v24.x"
WRAPPER_MARKER="# Managed by tellrun install.sh"

VERSION="latest"
TMP_DIR=""
STAGING_DIR=""
OS=""
ARCH=""
ORIGINAL_PATH="${PATH:-}"

NODE_DIR=""
NODE_BIN=""
NPM_BIN=""
USE_MANAGED_NODE=0
BIN_DIR=""
TELLRUN_BIN=""
PATH_HINT_NEEDED=0

C_B="" C_G="" C_Y="" C_R="" C_0=""
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != "dumb" ]; then
  C_B=$(printf '\033[1;34m')
  C_G=$(printf '\033[1;32m')
  C_Y=$(printf '\033[1;33m')
  C_R=$(printf '\033[1;31m')
  C_0=$(printf '\033[0m')
fi

info() { printf '%s==>%s %s\n' "$C_B" "$C_0" "$1"; }
ok()   { printf '%s✓%s %s\n' "$C_G" "$C_0" "$1"; }
warn() { printf '%s!%s %s\n' "$C_Y" "$C_0" "$1" >&2; }
die()  { printf '%s✗%s %s\n' "$C_R" "$C_0" "$1" >&2; exit 1; }

cleanup() {
  [ -z "${TMP_DIR:-}" ] || rm -rf "$TMP_DIR"
  [ -z "${STAGING_DIR:-}" ] || rm -rf "$STAGING_DIR"
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --version)
        [ "$#" -ge 2 ] || die "Missing value for --version."
        VERSION="$2"
        shift 2
        ;;
      --version=*)
        VERSION="${1#*=}"
        shift
        ;;
      -h | --help)
        cat <<'EOF'
Usage:
  curl -fsSL https://raw.githubusercontent.com/chaoyue1998/tellrun/main/install.sh | sh
  curl -fsSL https://raw.githubusercontent.com/chaoyue1998/tellrun/main/install.sh | sh -s -- --version <ver>

Options:
  --version <ver>  Install a specific Tellrun version (default: latest)
  -h, --help       Show this help message
EOF
        exit 0
        ;;
      *) die "Unknown option: $1 (use --help for usage)" ;;
    esac
  done
  case "$VERSION" in v[0-9]*) VERSION="${VERSION#v}" ;; esac
  case "$VERSION" in "" | *[!A-Za-z0-9._+-]*) die "Invalid version: $VERSION" ;; esac
}

shell_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

path_contains() {
  target="${1%/}"
  case ":${2:-$PATH}:" in
    *":${target}:"* | *":${target}/:"*) return 0 ;;
    *) return 1 ;;
  esac
}

detect_platform() {
  case "$(uname -s 2>/dev/null || true)" in
    Linux) OS="linux" ;;
    Darwin) OS="darwin" ;;
    *) die "Unsupported OS. On Windows, install Node.js 24.5.0+ and run: npm install -g tellrun && tellrun setup" ;;
  esac
  case "$(uname -m 2>/dev/null || true)" in
    x86_64 | amd64) ARCH="x64" ;;
    arm64 | aarch64) ARCH="arm64" ;;
    *) die "Unsupported architecture: $(uname -m)" ;;
  esac
  if [ "$OS" = "darwin" ] && [ "$ARCH" = "x64" ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || printf 0)" = "1" ]; then
    ARCH="arm64"
  fi
}

download() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 15 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$2" --tries=3 --timeout=15 "$1"
  else
    die "curl or wget is required."
  fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{print tolower($NF)}'
  else
    die "Cannot verify SHA-256 (no sha256sum, shasum, or openssl found)."
  fi
}

node_version() {
  [ -x "$1" ] || return 1
  ver=$("$1" -v 2>/dev/null || true)
  ver="${ver#v}"
  case "$ver" in
    [0-9]*.[0-9]*.[0-9]*) printf '%s\n' "$ver" ;;
    *) return 1 ;;
  esac
}

node_ok() {
  ver=$(node_version "$1" || true)
  [ -n "$ver" ] || return 1
  major="${ver%%.*}"
  rest="${ver#*.}"
  minor="${rest%%.*}"
  [ "$major" -gt 24 ] 2>/dev/null || { [ "$major" -eq 24 ] && [ "$minor" -ge 5 ]; } 2>/dev/null
}

find_npm() {
  dir=$(dirname "$1")
  if [ -x "$dir/npm" ]; then
    printf '%s\n' "$dir/npm"
  else
    command -v npm 2>/dev/null || return 1
  fi
}

install_managed_node() {
  if [ "$OS" = "linux" ] && { [ -f /etc/alpine-release ] || ldd --version 2>&1 | grep -qi musl; }; then
    die "musl/Alpine Linux detected. Install Node.js 24.5.0+ and npm first (e.g. 'apk add nodejs npm'), then retry."
  fi
  command -v tar >/dev/null 2>&1 || die "'tar' is required to install Node.js."

  info "Node.js >= 24.5.0 not found; downloading Node.js 24 LTS..."
  shasums="$TMP_DIR/SHASUMS256.txt"
  download "$NODE_DIST_BASE/SHASUMS256.txt" "$shasums" || die "Failed to fetch Node.js release metadata."

  entry=$(awk -v os="$OS" -v arch="$ARCH" '
    $2 ~ ("^node-v24\\.[0-9]+\\.[0-9]+-" os "-" arch "\\.tar\\.gz$") { print tolower($1) " " $2; exit }
  ' "$shasums")
  [ -n "$entry" ] || die "No Node.js 24 archive found for ${OS}-${ARCH}."

  expected_sha="${entry%% *}"
  archive="${entry#* }"
  tarball="$TMP_DIR/$archive"

  info "Downloading $archive..."
  download "$NODE_DIST_BASE/$archive" "$tarball" || die "Failed to download $archive."
  actual_sha=$(sha256_of "$tarball")
  [ "$actual_sha" = "$expected_sha" ] || die "SHA-256 checksum mismatch for $archive."
  ok "Verified $archive"

  mkdir -p "$(dirname "$NODE_DIR")"
  chmod 700 "$(dirname "$NODE_DIR")" 2>/dev/null || true

  STAGING_DIR="${NODE_DIR}.staging.$$"
  rm -rf "$STAGING_DIR"
  mkdir -p "$STAGING_DIR"
  tar -xzf "$tarball" -C "$STAGING_DIR" || die "Failed to extract $archive."

  extracted="$STAGING_DIR/${archive%.tar.gz}"
  if [ ! -x "$extracted/bin/node" ] || [ ! -x "$extracted/bin/npm" ] || ! node_ok "$extracted/bin/node"; then
    die "Downloaded Node.js binary is unusable (Linux requires glibc >= 2.28)."
  fi

  backup=""
  if [ -e "$NODE_DIR" ]; then
    backup="${NODE_DIR}.old.$$"
    rm -rf "$backup"
    mv "$NODE_DIR" "$backup"
  fi
  if mv "$extracted" "$NODE_DIR"; then
    rm -rf "$STAGING_DIR" "$backup"
    STAGING_DIR=""
  else
    [ -n "$backup" ] && mv "$backup" "$NODE_DIR" 2>/dev/null || true
    die "Failed to install Node.js into $NODE_DIR."
  fi
  ok "Installed Node.js v$(node_version "$NODE_DIR/bin/node") into $NODE_DIR"
}

ensure_node_and_npm() {
  sys_node=$(command -v node 2>/dev/null || true)
  if [ -n "$sys_node" ] && node_ok "$sys_node"; then
    sys_npm=$(find_npm "$sys_node" || true)
    if [ -n "$sys_npm" ]; then
      NODE_BIN="$sys_node"
      NPM_BIN="$sys_npm"
      ok "Using Node.js v$(node_version "$NODE_BIN") ($NODE_BIN)"
      return 0
    fi
  elif [ -n "$sys_node" ]; then
    info "System Node.js is v$(node_version "$sys_node" || printf unknown) (requires >= 24.5.0); using private Node.js 24."
  fi

  if [ ! -x "$NODE_DIR/bin/node" ] || [ ! -x "$NODE_DIR/bin/npm" ] || ! node_ok "$NODE_DIR/bin/node"; then
    install_managed_node
  else
    ok "Using Tellrun-managed Node.js v$(node_version "$NODE_DIR/bin/node") ($NODE_DIR/bin/node)"
  fi
  NODE_BIN="$NODE_DIR/bin/node"
  NPM_BIN="$NODE_DIR/bin/npm"
  USE_MANAGED_NODE=1
}

is_writable() {
  dir="$1"
  while [ ! -e "$dir" ]; do
    parent=$(dirname "$dir")
    [ "$parent" != "$dir" ] || return 1
    dir="$parent"
  done
  [ -d "$dir" ] && [ -w "$dir" ]
}

install_tellrun() {
  node_bin_dir=$(dirname "$NODE_BIN")
  if [ "$USE_MANAGED_NODE" = "1" ]; then
    prefix="$NODE_DIR"
  else
    prefix=$(unset npm_config_prefix NPM_CONFIG_PREFIX; PATH="$node_bin_dir:$PATH" "$NPM_BIN" config get prefix 2>/dev/null || true)
    prefix="${prefix%/}"
    if [ -z "$prefix" ] || ! is_writable "$prefix/bin" || ! is_writable "$prefix/lib/node_modules" \
      || { [ -e "$prefix/lib/node_modules/tellrun" ] && [ ! -w "$prefix/lib/node_modules/tellrun" ]; }; then
      prefix="$HOME/.local"
      mkdir -p "$prefix"
      info "Global npm prefix is not writable; installing to $prefix"
    fi
  fi

  info "Installing tellrun@${VERSION} via npm..."
  (
    unset npm_config_prefix NPM_CONFIG_PREFIX
    PATH="$node_bin_dir:$PATH" "$NPM_BIN" install --global --prefix "$prefix" \
      --no-audit --no-fund --loglevel=warn "tellrun@${VERSION}"
  ) || die "Failed to install tellrun@${VERSION} via npm."

  wrapper="$HOME/.local/bin/tellrun"
  if [ "$USE_MANAGED_NODE" = "1" ]; then
    entry="$prefix/lib/node_modules/tellrun/dist/cli.js"
    [ -f "$entry" ] || die "Missing $entry after installation."
    BIN_DIR="$HOME/.local/bin"
    TELLRUN_BIN="$wrapper"
    mkdir -p "$BIN_DIR"
    if [ -e "$wrapper" ] && [ ! -L "$wrapper" ] && ! grep -Fq "$WRAPPER_MARKER" "$wrapper" 2>/dev/null; then
      die "Refusing to overwrite existing non-Tellrun file at $wrapper."
    fi
    tmp_wrapper="${wrapper}.tmp.$$"
    cat >"$tmp_wrapper" <<EOF
#!/bin/sh
${WRAPPER_MARKER}
ENTRY=$(shell_quote "$entry")
[ -f "\$ENTRY" ] || { printf 'tellrun is no longer installed at %s.\n' "\$ENTRY" >&2; exit 127; }
exec $(shell_quote "$NODE_BIN") "\$ENTRY" "\$@"
EOF
    chmod 755 "$tmp_wrapper"
    mv -f "$tmp_wrapper" "$wrapper"
  else
    BIN_DIR="$prefix/bin"
    TELLRUN_BIN="$BIN_DIR/tellrun"
    [ -x "$TELLRUN_BIN" ] || die "Missing $TELLRUN_BIN after installation."
    if [ "$wrapper" != "$TELLRUN_BIN" ] && [ -f "$wrapper" ] && [ ! -L "$wrapper" ] \
      && grep -Fq "$WRAPPER_MARKER" "$wrapper" 2>/dev/null; then
      rm -f "$wrapper"
    fi
  fi

  installed_ver=$("$TELLRUN_BIN" --version 2>/dev/null || true)
  [ -n "$installed_ver" ] || die "Failed to verify $TELLRUN_BIN."
  ok "Installed Tellrun v${installed_ver} ($TELLRUN_BIN)"
}

profile_path() {
  case "${1%/}" in
    "$HOME") printf '$HOME' ;;
    "$HOME"/*) printf '$HOME/%s' "${1#"$HOME"/}" ;;
    *) printf '%s' "${1%/}" ;;
  esac
}

append_line() {
  file="$1" line="$2"
  [ -f "$file" ] && grep -Fq "$line" "$file" 2>/dev/null && return 0
  mkdir -p "$(dirname "$file")" 2>/dev/null || return 1
  printf '\n# Added by Tellrun installer\n%s\n' "$line" >>"$file" 2>/dev/null
}

ensure_bin_in_path() {
  if path_contains "$BIN_DIR" "$ORIGINAL_PATH"; then
    resolved=$(command -v tellrun 2>/dev/null || true)
    if [ -n "$resolved" ] && [ "$resolved" != "$TELLRUN_BIN" ]; then
      warn "Another 'tellrun' exists earlier in PATH: $resolved (new: $TELLRUN_BIN)"
    fi
    return 0
  fi

  PATH="$BIN_DIR:$PATH"
  export PATH
  PATH_HINT_NEEDED=1

  display_dir=$(profile_path "$BIN_DIR")
  export_line="export PATH=\"${display_dir}:\$PATH\""
  target=""

  case "$(basename "${SHELL:-sh}")" in
    zsh) target="${ZDOTDIR:-$HOME}/.zshrc" ;;
    bash)
      if [ "$OS" = "darwin" ]; then
        target="$HOME/.bash_profile"
        [ -f "$HOME/.bashrc" ] && append_line "$HOME/.bashrc" "$export_line" || true
      elif [ -f "$HOME/.bashrc" ]; then
        target="$HOME/.bashrc"
      else
        target="$HOME/.profile"
      fi
      ;;
    fish)
      fish_conf="${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/tellrun.fish"
      fish_line="fish_add_path \"${display_dir}\""
      if append_line "$fish_conf" "$fish_line"; then
        ok "Added $BIN_DIR to PATH in $fish_conf"
      fi
      return 0
      ;;
    *) target="$HOME/.profile" ;;
  esac

  if [ -n "$target" ] && append_line "$target" "$export_line"; then
    ok "Added $BIN_DIR to PATH in $target"
  fi
}

print_path_hint() {
  [ "$PATH_HINT_NEEDED" = "1" ] || return 0
  display_dir=$(profile_path "$BIN_DIR")
  printf '\n'
  info "Open a new terminal or run:"
  if [ "$(basename "${SHELL:-sh}")" = "fish" ]; then
    printf '  fish_add_path "%s"\n' "$display_dir"
  else
    printf '  export PATH="%s:$PATH"\n' "$display_dir"
  fi
}

run_setup() {
  if ! { [ -t 1 ] && ( : </dev/tty ) 2>/dev/null; }; then
    warn "No interactive terminal detected; skipping 'tellrun setup'."
    print_path_hint
    printf '\nRun "tellrun setup" in an interactive terminal to configure Tellrun.\n'
    return 0
  fi

  codex_path=$(command -v codex 2>/dev/null || true)
  agy_path=$(command -v agy 2>/dev/null || true)
  if [ -z "$codex_path" ] && [ -z "$agy_path" ]; then
    printf '\n'
    warn "Neither Codex CLI (codex) nor Antigravity CLI (agy) was found in PATH."
    printf '  - Codex CLI:       curl -fsSL https://chatgpt.com/codex/install.sh | sh\n' >&2
    printf '  - Antigravity CLI: https://antigravity.google/\n\n' >&2
    printf 'Continue with "tellrun setup" anyway? [y/N] ' >&2
    IFS= read -r reply </dev/tty || reply=""
    case "$reply" in
      y | Y | yes | YES) ;;
      *)
        print_path_hint
        printf '\nInstall Codex CLI or Antigravity CLI, then run: tellrun setup\n'
        return 0
        ;;
    esac
  fi

  printf '\n'
  info "Launching 'tellrun setup'..."
  status=0
  "$TELLRUN_BIN" setup </dev/tty || status=$?
  print_path_hint
  return "$status"
}

main() {
  parse_args "$@"
  [ -n "${HOME:-}" ] || die "HOME is not set."
  NODE_DIR="$HOME/.tellrun/node"

  trap cleanup EXIT
  trap 'cleanup; exit 130' INT
  trap 'cleanup; exit 143' TERM
  TMP_DIR=$(mktemp -d 2>/dev/null || mktemp -d -t tellrun-install)

  detect_platform
  info "Installing Tellrun (${OS}/${ARCH})"
  ensure_node_and_npm
  install_tellrun
  ensure_bin_in_path
  run_setup
}

main "$@"
