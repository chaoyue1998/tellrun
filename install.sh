#!/bin/sh
# Tellrun one-line installer and setup launcher for Linux and macOS.
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/chaoyue1998/tellrun/main/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/chaoyue1998/tellrun/main/install.sh | sh -s -- --no-setup

set -eu

PACKAGE_NAME="tellrun"
REPO_URL="https://github.com/chaoyue1998/tellrun"
MIN_NODE_MAJOR=24
MIN_NODE_MINOR=5
WRAPPER_MARKER="# Managed by tellrun install.sh"

TELLRUN_VERSION="${TELLRUN_VERSION:-latest}"
TELLRUN_NO_SETUP="${TELLRUN_NO_SETUP:-0}"
TELLRUN_NO_MODIFY_PATH="${TELLRUN_NO_MODIFY_PATH:-0}"
TELLRUN_PREFIX="${TELLRUN_PREFIX:-}"
TELLRUN_NODE_DIR="${TELLRUN_NODE_DIR:-}"
TELLRUN_NODE_DIST_URL="${TELLRUN_NODE_DIST_URL:-https://nodejs.org/dist}"

TMP_DIR=""
NODE_STAGING_DIR=""
OS=""
ARCH=""
USE_COLOR=0
ORIGINAL_PATH="${PATH:-}"

NODE_BIN=""
NPM_BIN=""
NODE_BIN_DIR=""
USE_MANAGED_NODE=0
INSTALL_PREFIX=""
BIN_DIR=""
TELLRUN_BIN=""
UPDATED_PROFILES=""
PATH_HINT_NEEDED=0

init_colors() {
  if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != "dumb" ]; then
    USE_COLOR=1
  fi
}

info() {
  if [ "$USE_COLOR" = "1" ]; then
    printf '\033[1;34m==>\033[0m %s\n' "$1"
  else
    printf '==> %s\n' "$1"
  fi
}

ok() {
  if [ "$USE_COLOR" = "1" ]; then
    printf '\033[1;32m✓\033[0m %s\n' "$1"
  else
    printf '[ok] %s\n' "$1"
  fi
}

warn() {
  if [ "$USE_COLOR" = "1" ]; then
    printf '\033[1;33m!\033[0m %s\n' "$1" >&2
  else
    printf '[warn] %s\n' "$1" >&2
  fi
}

die() {
  if [ "$USE_COLOR" = "1" ]; then
    printf '\033[1;31m✗\033[0m %s\n' "$1" >&2
  else
    printf '[error] %s\n' "$1" >&2
  fi
  exit 1
}

cleanup() {
  if [ -n "${TMP_DIR:-}" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
  if [ -n "${NODE_STAGING_DIR:-}" ] && [ -d "$NODE_STAGING_DIR" ]; then
    rm -rf "$NODE_STAGING_DIR"
  fi
}

usage() {
  cat <<'EOF'
Tellrun installer and setup launcher

Usage:
  curl -fsSL https://raw.githubusercontent.com/chaoyue1998/tellrun/main/install.sh | sh
  curl -fsSL https://raw.githubusercontent.com/chaoyue1998/tellrun/main/install.sh | sh -s -- [options]

Options:
  -v, --version <ver>   Install a specific Tellrun version or dist-tag (default: latest)
      --prefix <dir>    Custom npm global install prefix (when using system Node.js)
      --no-setup        Install Tellrun without launching 'tellrun setup'
      --no-modify-path  Do not update shell profile files when adjusting PATH
  -h, --help            Show this help message

Environment variables:
  TELLRUN_VERSION         Same as --version (default: latest)
  TELLRUN_PREFIX          Same as --prefix
  TELLRUN_NO_SETUP        Set to 1 to skip 'tellrun setup'
  TELLRUN_NO_MODIFY_PATH  Set to 1 to skip modifying shell profile files
  TELLRUN_NODE_DIR        Directory for Tellrun-managed Node.js (default: ~/.tellrun/node)
  TELLRUN_NODE_DIST_URL   Node.js binary mirror base URL (default: https://nodejs.org/dist)
  NPM_CONFIG_REGISTRY     Custom npm registry URL (standard npm environment variable)
EOF
}

is_truthy() {
  case "${1:-}" in
    1 | true | TRUE | yes | YES | on | ON) return 0 ;;
    *) return 1 ;;
  esac
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -v | --version)
        [ "$#" -ge 2 ] || die "Missing value for $1."
        TELLRUN_VERSION="$2"
        shift 2
        ;;
      --version=*)
        TELLRUN_VERSION="${1#*=}"
        shift
        ;;
      --prefix)
        [ "$#" -ge 2 ] || die "Missing value for $1."
        TELLRUN_PREFIX="$2"
        shift 2
        ;;
      --prefix=*)
        TELLRUN_PREFIX="${1#*=}"
        shift
        ;;
      --no-setup)
        TELLRUN_NO_SETUP="1"
        shift
        ;;
      --no-modify-path)
        TELLRUN_NO_MODIFY_PATH="1"
        shift
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      *)
        die "Unknown option: $1 (use --help for usage)"
        ;;
    esac
  done

  case "$TELLRUN_VERSION" in
    v[0-9]*)
      TELLRUN_VERSION="${TELLRUN_VERSION#v}"
      ;;
  esac
  if [ -z "$TELLRUN_VERSION" ]; then
    die "TELLRUN_VERSION cannot be empty."
  fi
  case "$TELLRUN_VERSION" in
    *[!A-Za-z0-9._+-]*)
      die "Invalid version or tag: $TELLRUN_VERSION"
      ;;
  esac

  if is_truthy "$TELLRUN_NO_SETUP"; then
    TELLRUN_NO_SETUP="1"
  else
    TELLRUN_NO_SETUP="0"
  fi

  if is_truthy "$TELLRUN_NO_MODIFY_PATH"; then
    TELLRUN_NO_MODIFY_PATH="1"
  else
    TELLRUN_NO_MODIFY_PATH="0"
  fi
}

shell_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

abs_path() {
  case "$1" in
    /) printf '/\n' ;;
    /*) printf '%s\n' "${1%/}" ;;
    *) printf '%s/%s\n' "$PWD" "${1%/}" ;;
  esac
}

path_contains() {
  target="${1%/}"
  case ":${2:-$PATH}:" in
    *":${target}:"* | *":${target}/:"*) return 0 ;;
    *) return 1 ;;
  esac
}

has_tty() {
  [ -t 1 ] && ( : </dev/tty ) 2>/dev/null
}

detect_platform() {
  raw_os=$(uname -s 2>/dev/null || printf 'unknown')
  case "$raw_os" in
    Linux) OS="linux" ;;
    Darwin) OS="darwin" ;;
    *)
      die "Unsupported OS: $raw_os. Tellrun's installer supports Linux and macOS. On Windows, install Node.js 24.5.0+ and run: npm install -g tellrun && tellrun setup"
      ;;
  esac

  raw_arch=$(uname -m 2>/dev/null || printf 'unknown')
  case "$raw_arch" in
    x86_64 | amd64) ARCH="x64" ;;
    arm64 | aarch64) ARCH="arm64" ;;
    *)
      die "Unsupported CPU architecture: $raw_arch (expected x86_64 or arm64)."
      ;;
  esac

  # On Apple Silicon running inside a Rosetta shell, prefer native arm64 binaries.
  if [ "$OS" = "darwin" ] && [ "$ARCH" = "x64" ]; then
    if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || printf '0')" = "1" ]; then
      ARCH="arm64"
    fi
  fi
}

is_musl_linux() {
  [ "$OS" = "linux" ] || return 1
  if [ -f /etc/alpine-release ]; then
    return 0
  fi
  if command -v ldd >/dev/null 2>&1; then
    if ldd --version 2>&1 | grep -qi musl; then
      return 0
    fi
  fi
  return 1
}

download_file() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 15 -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" --tries=3 --timeout=15 "$url"
  else
    die "Neither curl nor wget is installed. Install curl or wget and retry."
  fi
}

sha256_file() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print tolower($NF)}'
  else
    die "Cannot verify SHA-256 checksum (no sha256sum, shasum, or openssl found)."
  fi
}

node_version_of() {
  bin="$1"
  [ -x "$bin" ] || return 1
  raw=$("$bin" -v 2>/dev/null || true)
  raw="${raw#v}"
  case "$raw" in
    [0-9]*.[0-9]*.[0-9]*)
      printf '%s\n' "$raw"
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

node_meets_requirement() {
  ver=$(node_version_of "$1" || true)
  [ -n "$ver" ] || return 1
  major="${ver%%.*}"
  rest="${ver#*.}"
  minor="${rest%%.*}"
  case "$major$minor" in
    *[!0-9]*) return 1 ;;
  esac
  if [ "$major" -gt "$MIN_NODE_MAJOR" ]; then
    return 0
  fi
  if [ "$major" -eq "$MIN_NODE_MAJOR" ] && [ "$minor" -ge "$MIN_NODE_MINOR" ]; then
    return 0
  fi
  return 1
}

find_npm_for_node() {
  node_dir=$(dirname "$1")
  if [ -x "$node_dir/npm" ]; then
    printf '%s\n' "$node_dir/npm"
    return 0
  fi
  found_npm=$(command -v npm 2>/dev/null || true)
  if [ -n "$found_npm" ] && [ -x "$found_npm" ]; then
    printf '%s\n' "$found_npm"
    return 0
  fi
  return 1
}

install_managed_node() {
  if is_musl_linux; then
    die "Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0 is required. Official Node.js binaries are built for glibc and do not run on musl/Alpine Linux. Install Node.js 24.5.0+ and npm via your system package manager (e.g. 'apk add nodejs npm'), then re-run this script."
  fi

  command -v tar >/dev/null 2>&1 || die "'tar' is required to install Node.js."

  base_url="${TELLRUN_NODE_DIST_URL%/}/latest-v24.x"
  shasums_file="$TMP_DIR/SHASUMS256.txt"

  info "Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0 not found; downloading Node.js 24 LTS..."
  download_file "$base_url/SHASUMS256.txt" "$shasums_file" \
    || die "Failed to fetch Node.js release metadata from $base_url/SHASUMS256.txt. Check network/proxy or set TELLRUN_NODE_DIST_URL."

  node_entry=$(awk -v os="$OS" -v arch="$ARCH" '
    $2 ~ ("^node-v24\\.[0-9]+\\.[0-9]+-" os "-" arch "\\.tar\\.gz$") {
      print tolower($1) " " $2
      exit
    }
  ' "$shasums_file")

  if [ -z "$node_entry" ]; then
    die "Could not find a Node.js 24 archive for ${OS}-${ARCH} in $base_url/SHASUMS256.txt."
  fi

  expected_sha="${node_entry%% *}"
  archive_name="${node_entry#* }"
  archive_base="${archive_name%.tar.gz}"
  archive_path="$TMP_DIR/$archive_name"

  info "Downloading $archive_name..."
  download_file "$base_url/$archive_name" "$archive_path" \
    || die "Failed to download $base_url/$archive_name."

  actual_sha=$(sha256_file "$archive_path")
  if [ "$actual_sha" != "$expected_sha" ]; then
    die "SHA-256 checksum mismatch for $archive_name (expected $expected_sha, got $actual_sha)."
  fi
  ok "Verified SHA-256 checksum for $archive_name"

  node_parent=$(dirname "$TELLRUN_NODE_DIR")
  mkdir -p "$node_parent"
  if [ "$node_parent" = "$HOME/.tellrun" ]; then
    chmod 700 "$node_parent" 2>/dev/null || true
  fi

  NODE_STAGING_DIR="${TELLRUN_NODE_DIR}.staging.$$"
  rm -rf "$NODE_STAGING_DIR"
  mkdir -p "$NODE_STAGING_DIR"

  tar -xzf "$archive_path" -C "$NODE_STAGING_DIR" \
    || die "Failed to extract $archive_name."

  extracted_dir="$NODE_STAGING_DIR/$archive_base"
  if [ ! -x "$extracted_dir/bin/node" ] || [ ! -x "$extracted_dir/bin/npm" ]; then
    die "Extracted Node.js archive is missing bin/node or bin/npm."
  fi

  if ! node_meets_requirement "$extracted_dir/bin/node"; then
    die "Downloaded Node.js binary could not run or is below ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0. Check system compatibility (Linux requires glibc >= 2.28)."
  fi

  # Replace existing managed Node atomically on the same filesystem.
  backup_dir=""
  if [ -e "$TELLRUN_NODE_DIR" ]; then
    backup_dir="${TELLRUN_NODE_DIR}.old.$$"
    rm -rf "$backup_dir"
    mv "$TELLRUN_NODE_DIR" "$backup_dir"
  fi

  if mv "$extracted_dir" "$TELLRUN_NODE_DIR"; then
    rm -rf "$NODE_STAGING_DIR"
    NODE_STAGING_DIR=""
    if [ -n "$backup_dir" ] && [ -e "$backup_dir" ]; then
      rm -rf "$backup_dir"
    fi
  else
    if [ -n "$backup_dir" ] && [ -e "$backup_dir" ]; then
      mv "$backup_dir" "$TELLRUN_NODE_DIR" 2>/dev/null || true
    fi
    die "Failed to move Node.js into $TELLRUN_NODE_DIR."
  fi

  installed_node_ver=$(node_version_of "$TELLRUN_NODE_DIR/bin/node")
  ok "Installed Node.js v${installed_node_ver} into $TELLRUN_NODE_DIR"
}

ensure_node_and_npm() {
  system_node=$(command -v node 2>/dev/null || true)
  if [ -n "$system_node" ] && node_meets_requirement "$system_node"; then
    system_npm=$(find_npm_for_node "$system_node" || true)
    if [ -n "$system_npm" ]; then
      NODE_BIN="$system_node"
      NPM_BIN="$system_npm"
      NODE_BIN_DIR=$(dirname "$NODE_BIN")
      USE_MANAGED_NODE=0
      ok "Using Node.js v$(node_version_of "$NODE_BIN") ($NODE_BIN)"
      return 0
    fi
    warn "Found Node.js at $system_node, but npm was not found."
  elif [ -n "$system_node" ]; then
    cur_ver=$(node_version_of "$system_node" || printf 'unknown')
    info "System Node.js is v${cur_ver} (Tellrun requires >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0); using a private Node.js 24 runtime for Tellrun."
  fi

  # Reuse existing Tellrun-managed Node.js if it already meets the version requirement.
  if [ -x "$TELLRUN_NODE_DIR/bin/node" ] \
    && [ -x "$TELLRUN_NODE_DIR/bin/npm" ] \
    && node_meets_requirement "$TELLRUN_NODE_DIR/bin/node"; then
    NODE_BIN="$TELLRUN_NODE_DIR/bin/node"
    NPM_BIN="$TELLRUN_NODE_DIR/bin/npm"
    NODE_BIN_DIR="$TELLRUN_NODE_DIR/bin"
    USE_MANAGED_NODE=1
    ok "Using Tellrun-managed Node.js v$(node_version_of "$NODE_BIN") ($NODE_BIN)"
    return 0
  fi

  install_managed_node
  NODE_BIN="$TELLRUN_NODE_DIR/bin/node"
  NPM_BIN="$TELLRUN_NODE_DIR/bin/npm"
  NODE_BIN_DIR="$TELLRUN_NODE_DIR/bin"
  USE_MANAGED_NODE=1
}

is_dir_writable_or_creatable() {
  dir="$1"
  while [ ! -e "$dir" ]; do
    parent=$(dirname "$dir")
    if [ "$parent" = "$dir" ]; then
      return 1
    fi
    dir="$parent"
  done
  [ -d "$dir" ] && [ -w "$dir" ]
}

is_writable_npm_prefix() {
  prefix="$1"
  [ -n "$prefix" ] || return 1
  is_dir_writable_or_creatable "$prefix/bin" || return 1
  is_dir_writable_or_creatable "$prefix/lib/node_modules" || return 1
  if [ -e "$prefix/lib/node_modules/$PACKAGE_NAME" ] && [ ! -w "$prefix/lib/node_modules/$PACKAGE_NAME" ]; then
    return 1
  fi
  return 0
}

write_managed_wrapper() {
  wrapper_path="$1"
  node_exec="$2"
  cli_entry="$3"

  wrapper_dir=$(dirname "$wrapper_path")
  mkdir -p "$wrapper_dir"

  if [ -e "$wrapper_path" ] && [ ! -L "$wrapper_path" ]; then
    if ! grep -Fq "$WRAPPER_MARKER" "$wrapper_path" 2>/dev/null; then
      die "Refusing to overwrite existing non-Tellrun file at $wrapper_path. Remove or move it, then retry."
    fi
  fi

  quoted_node=$(shell_quote "$node_exec")
  quoted_entry=$(shell_quote "$cli_entry")
  tmp_wrapper="${wrapper_path}.tmp.$$"

  cat >"$tmp_wrapper" <<EOF
#!/bin/sh
${WRAPPER_MARKER}
ENTRY=${quoted_entry}
if [ ! -f "\$ENTRY" ]; then
  printf 'tellrun is no longer installed at %s. Remove %s if no longer needed.\n' "\$ENTRY" "\$0" >&2
  exit 127
fi
exec ${quoted_node} "\$ENTRY" "\$@"
EOF
  chmod 755 "$tmp_wrapper"
  mv -f "$tmp_wrapper" "$wrapper_path"
}

remove_stale_managed_wrapper() {
  wrapper_path="$HOME/.local/bin/$PACKAGE_NAME"
  if [ "$wrapper_path" = "$TELLRUN_BIN" ]; then
    return 0
  fi
  if [ -f "$wrapper_path" ] && [ ! -L "$wrapper_path" ]; then
    if grep -Fq "$WRAPPER_MARKER" "$wrapper_path" 2>/dev/null; then
      rm -f "$wrapper_path"
    fi
  fi
}

install_tellrun() {
  if [ "$USE_MANAGED_NODE" = "1" ]; then
    INSTALL_PREFIX="$TELLRUN_NODE_DIR"
  elif [ -n "$TELLRUN_PREFIX" ]; then
    INSTALL_PREFIX=$(abs_path "$TELLRUN_PREFIX")
    mkdir -p "$INSTALL_PREFIX"
  else
    default_prefix=$(
      unset npm_config_prefix NPM_CONFIG_PREFIX
      PATH="$NODE_BIN_DIR:$PATH" "$NPM_BIN" config get prefix 2>/dev/null || true
    )
    default_prefix="${default_prefix%/}"
    if is_writable_npm_prefix "$default_prefix"; then
      INSTALL_PREFIX="$default_prefix"
    else
      INSTALL_PREFIX="$HOME/.local"
      mkdir -p "$INSTALL_PREFIX"
      info "Global npm prefix (${default_prefix:-unknown}) is not writable; installing to $INSTALL_PREFIX"
    fi
  fi

  info "Installing ${PACKAGE_NAME}@${TELLRUN_VERSION} via npm..."
  (
    unset npm_config_prefix NPM_CONFIG_PREFIX
    PATH="$NODE_BIN_DIR:$PATH" "$NPM_BIN" install \
      --global \
      --prefix "$INSTALL_PREFIX" \
      --no-audit \
      --no-fund \
      --loglevel=warn \
      "${PACKAGE_NAME}@${TELLRUN_VERSION}"
  ) || die "Failed to install ${PACKAGE_NAME}@${TELLRUN_VERSION} via npm. Check network, proxy, and permissions."

  if [ "$USE_MANAGED_NODE" = "1" ]; then
    cli_entry="$INSTALL_PREFIX/lib/node_modules/$PACKAGE_NAME/dist/cli.js"
    [ -f "$cli_entry" ] || die "Installation completed, but $cli_entry was not found."
    BIN_DIR="$HOME/.local/bin"
    TELLRUN_BIN="$BIN_DIR/$PACKAGE_NAME"
    write_managed_wrapper "$TELLRUN_BIN" "$NODE_BIN" "$cli_entry"
  else
    BIN_DIR="$INSTALL_PREFIX/bin"
    TELLRUN_BIN="$BIN_DIR/$PACKAGE_NAME"
    [ -x "$TELLRUN_BIN" ] || die "Installation completed, but $TELLRUN_BIN was not found."
    remove_stale_managed_wrapper
  fi

  installed_version=$("$TELLRUN_BIN" --version 2>/dev/null || true)
  [ -n "$installed_version" ] || die "Failed to verify installed $TELLRUN_BIN."
  ok "Installed Tellrun v${installed_version} ($TELLRUN_BIN)"
}

format_path_for_profile() {
  dir="${1%/}"
  case "$dir" in
    "$HOME") printf '$HOME' ;;
    "$HOME"/*) printf '$HOME/%s' "${dir#"$HOME"/}" ;;
    *) printf '%s' "$dir" ;;
  esac
}

append_posix_path_entry() {
  profile_file="$1"
  display_dir="$2"
  export_line="export PATH=\"${display_dir}:\$PATH\""

  if [ -f "$profile_file" ] && grep -Fq "$export_line" "$profile_file" 2>/dev/null; then
    return 0
  fi

  profile_dir=$(dirname "$profile_file")
  mkdir -p "$profile_dir" 2>/dev/null || return 1

  if {
    printf '\n# Added by Tellrun installer\n%s\n' "$export_line" >>"$profile_file"
  } 2>/dev/null; then
    if [ -n "$UPDATED_PROFILES" ]; then
      UPDATED_PROFILES="${UPDATED_PROFILES}, ${profile_file}"
    else
      UPDATED_PROFILES="$profile_file"
    fi
    return 0
  fi
  return 1
}

append_fish_path_entry() {
  fish_conf="${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/tellrun.fish"
  display_dir="$1"
  fish_line="fish_add_path \"${display_dir}\""

  if [ -f "$fish_conf" ] && grep -Fq "$fish_line" "$fish_conf" 2>/dev/null; then
    return 0
  fi

  mkdir -p "$(dirname "$fish_conf")" 2>/dev/null || return 1
  if {
    printf '# Added by Tellrun installer\n%s\n' "$fish_line" >"$fish_conf"
  } 2>/dev/null; then
    if [ -n "$UPDATED_PROFILES" ]; then
      UPDATED_PROFILES="${UPDATED_PROFILES}, ${fish_conf}"
    else
      UPDATED_PROFILES="$fish_conf"
    fi
    return 0
  fi
  return 1
}

ensure_bin_in_path() {
  if path_contains "$BIN_DIR" "$ORIGINAL_PATH"; then
    # Check whether another tellrun earlier in PATH shadows the newly installed one.
    resolved=$(command -v "$PACKAGE_NAME" 2>/dev/null || true)
    if [ -n "$resolved" ] && [ "$resolved" != "$TELLRUN_BIN" ]; then
      warn "Another 'tellrun' exists earlier in PATH: $resolved"
      warn "Newly installed binary is at: $TELLRUN_BIN"
    fi
    return 0
  fi

  PATH="$BIN_DIR:$PATH"
  export PATH
  PATH_HINT_NEEDED=1

  if [ "$TELLRUN_NO_MODIFY_PATH" = "1" ]; then
    return 0
  fi

  display_dir=$(format_path_for_profile "$BIN_DIR")
  login_shell=$(basename "${SHELL:-sh}")

  case "$login_shell" in
    zsh)
      append_posix_path_entry "${ZDOTDIR:-$HOME}/.zshrc" "$display_dir" \
        || warn "Could not update ${ZDOTDIR:-$HOME}/.zshrc; add $BIN_DIR to PATH manually."
      ;;
    bash)
      if [ "$OS" = "darwin" ]; then
        append_posix_path_entry "$HOME/.bash_profile" "$display_dir" \
          || warn "Could not update $HOME/.bash_profile; add $BIN_DIR to PATH manually."
        if [ -f "$HOME/.bashrc" ]; then
          append_posix_path_entry "$HOME/.bashrc" "$display_dir" || true
        fi
      else
        if [ -f "$HOME/.bashrc" ]; then
          append_posix_path_entry "$HOME/.bashrc" "$display_dir" \
            || warn "Could not update $HOME/.bashrc; add $BIN_DIR to PATH manually."
        else
          append_posix_path_entry "$HOME/.profile" "$display_dir" \
            || warn "Could not update $HOME/.profile; add $BIN_DIR to PATH manually."
        fi
      fi
      ;;
    fish)
      append_fish_path_entry "$display_dir" \
        || warn "Could not update fish config; add $BIN_DIR to PATH manually."
      ;;
    *)
      append_posix_path_entry "$HOME/.profile" "$display_dir" \
        || warn "Could not update $HOME/.profile; add $BIN_DIR to PATH manually."
      ;;
  esac

  if [ -n "$UPDATED_PROFILES" ]; then
    ok "Added $BIN_DIR to PATH in $UPDATED_PROFILES"
  fi
}

print_path_hint_if_needed() {
  if [ "$PATH_HINT_NEEDED" = "1" ]; then
    display_dir=$(format_path_for_profile "$BIN_DIR")
    printf '\n'
    info "To use 'tellrun' in your current terminal, open a new shell or run:"
    if [ "$(basename "${SHELL:-sh}")" = "fish" ]; then
      printf '  fish_add_path "%s"\n' "$display_dir"
    else
      printf '  export PATH="%s:$PATH"\n' "$display_dir"
    fi
  fi
}

print_next_steps() {
  print_path_hint_if_needed
  printf '\n'
  info "Next steps:"
  printf '  1. Make sure Codex CLI (codex) or Antigravity CLI (agy) is installed and signed in.\n'
  printf '  2. Run: tellrun setup\n'
  if [ -f "$HOME/.tellrun/config.json" ]; then
    printf '  (If Tellrun is already configured and running, run: tellrun restart)\n'
  fi
}

detect_coding_agents() {
  found_agents=""
  codex_path=$(command -v codex 2>/dev/null || true)
  agy_path=$(command -v agy 2>/dev/null || true)

  if [ -n "$codex_path" ]; then
    found_agents="codex ($codex_path)"
  fi
  if [ -n "$agy_path" ]; then
    if [ -n "$found_agents" ]; then
      found_agents="${found_agents}, agy ($agy_path)"
    else
      found_agents="agy ($agy_path)"
    fi
  fi

  if [ -n "$found_agents" ]; then
    ok "Detected coding agent CLI: $found_agents"
    return 0
  fi
  return 1
}

run_setup() {
  if [ "$TELLRUN_NO_SETUP" = "1" ]; then
    info "Skipping setup (--no-setup)."
    print_next_steps
    return 0
  fi

  if ! has_tty; then
    warn "No interactive terminal detected; skipping 'tellrun setup'."
    print_next_steps
    return 0
  fi

  if ! detect_coding_agents; then
    printf '\n'
    warn "Neither Codex CLI (codex) nor Antigravity CLI (agy) was found in PATH."
    printf 'Tellrun requires at least one coding agent CLI installed and signed in:\n' >&2
    printf '  - Codex CLI:       curl -fsSL https://chatgpt.com/codex/install.sh | sh\n' >&2
    printf '  - Antigravity CLI: https://antigravity.google/\n' >&2
    printf '\n' >&2
    printf 'Continue with "tellrun setup" anyway (e.g. if your agent CLI is at a custom path)? [y/N] ' >&2
    reply=""
    IFS= read -r reply </dev/tty || reply=""
    case "$reply" in
      y | Y | yes | YES) ;;
      *)
        print_next_steps
        return 0
        ;;
    esac
  fi

  printf '\n'
  info "Launching 'tellrun setup'..."
  setup_status=0
  "$TELLRUN_BIN" setup </dev/tty || setup_status=$?
  print_path_hint_if_needed
  return "$setup_status"
}

main() {
  init_colors
  parse_args "$@"

  [ -n "${HOME:-}" ] || die "HOME environment variable is not set."
  if [ -z "$TELLRUN_NODE_DIR" ]; then
    TELLRUN_NODE_DIR="$HOME/.tellrun/node"
  else
    TELLRUN_NODE_DIR=$(abs_path "$TELLRUN_NODE_DIR")
  fi

  trap cleanup EXIT
  trap 'cleanup; exit 130' INT
  trap 'cleanup; exit 143' TERM

  TMP_DIR=$(mktemp -d 2>/dev/null || mktemp -d -t tellrun-install)

  detect_platform
  info "Installing Tellrun (${OS}/${ARCH}) — ${REPO_URL}"
  ensure_node_and_npm
  install_tellrun
  ensure_bin_in_path
  run_setup
}

main "$@"
