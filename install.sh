#!/bin/sh
# Roots installer.
#
# Downloads a published Roots release for this machine, verifies its checksum,
# and installs the program. Supported: Linux x86_64 and arm64 (glibc) and macOS
# on Apple Silicon. On Windows it runs in WSL only.
#
# Environment:
#   ROOTS_VERSION       Release tag to install, such as v0.1.0. Default: latest.
#   ROOTS_INSTALL_DIR   Absolute install directory. Default: $HOME/.local/bin.
#   ROOTS_RELEASES_URL  Releases base URL (https only). Default: GitHub.
#
# The whole script is one function called on the last line, so a truncated
# download cannot run a partial installer.

set -eu

roots_install() {
  releases_url="${ROOTS_RELEASES_URL:-https://github.com/Coding-M8s/roots/releases}"
  work_dir=""
  staged=""

  say() { printf '%s\n' "$*"; }
  fail() {
    printf 'roots install: %s\n' "$*" >&2
    exit 1
  }
  cleanup() {
    if [ -n "$staged" ]; then rm -f "$staged"; fi
    if [ -n "$work_dir" ]; then rm -rf "$work_dir"; fi
  }
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  is_release_tag() {
    case "$1" in
      "" | *[!v0-9.]*) return 1 ;;
    esac
    printf '%s\n' "$1" | grep -Eq '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
  }

  fetch() {
    curl --proto '=https' --proto-redir '=https' --tlsv1.2 \
      --fail --silent --show-error --location "$@"
  }

  # Refuse unsupported machines before any download.
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os" in
    Linux)
      case "$arch" in
        x86_64 | amd64) target="linux-x64" ;;
        aarch64 | arm64) target="linux-arm64" ;;
        *) fail "Linux $arch is not supported. Roots has builds for x86_64 and arm64." ;;
      esac
      if ! getconf GNU_LIBC_VERSION >/dev/null 2>&1; then
        fail "this Linux system does not use glibc. musl and Alpine are not supported."
      fi
      ;;
    Darwin)
      case "$arch" in
        arm64) target="macos-arm64" ;;
        *) fail "macOS $arch is not supported. Roots has a build for Apple Silicon only." ;;
      esac
      ;;
    MINGW* | MSYS* | CYGWIN*) fail "Roots does not run on Windows itself. Use WSL: run this line in your Linux system there." ;;
    *) fail "$os is not supported. Roots has builds for Linux and macOS." ;;
  esac

  case "$releases_url" in
    https://*) ;;
    *) fail "ROOTS_RELEASES_URL must start with https://" ;;
  esac
  releases_url="${releases_url%/}"

  if [ -n "${ROOTS_INSTALL_DIR:-}" ]; then
    install_dir="$ROOTS_INSTALL_DIR"
  elif [ -n "${HOME:-}" ]; then
    install_dir="$HOME/.local/bin"
  else
    fail "HOME is not set. Set ROOTS_INSTALL_DIR to an absolute directory."
  fi
  case "$install_dir" in
    /*) ;;
    *) fail "ROOTS_INSTALL_DIR must be an absolute path." ;;
  esac
  install_dir="${install_dir%/}"
  if [ -z "$install_dir" ]; then fail "ROOTS_INSTALL_DIR must not be the root directory."; fi

  command -v curl >/dev/null 2>&1 || fail "curl is required."
  command -v tar >/dev/null 2>&1 || fail "tar is required."
  if command -v sha256sum >/dev/null 2>&1; then
    verify_checksums() { sha256sum -c "$1" >/dev/null; }
  elif command -v shasum >/dev/null 2>&1; then
    verify_checksums() { shasum -a 256 -c "$1" >/dev/null; }
  else
    fail "sha256sum or shasum is required to verify the download. Nothing was installed."
  fi

  if [ -n "${ROOTS_VERSION:-}" ]; then
    tag="$ROOTS_VERSION"
    is_release_tag "$tag" || fail "ROOTS_VERSION must be a release tag such as v0.1.0."
  else
    # The latest release page redirects to its tag; this avoids the rate-limited API.
    latest="$(fetch --head --output /dev/null --write-out '%{url_effective}' "$releases_url/latest")" ||
      fail "could not find the latest release at $releases_url/latest"
    tag="${latest##*/}"
    is_release_tag "$tag" ||
      fail "could not read a release tag from $releases_url/latest. Set ROOTS_VERSION to choose one."
  fi

  archive="roots-$target.tar.gz"
  checksums="SHA256SUMS.txt"
  download_url="$releases_url/download/$tag"
  work_dir="$(mktemp -d "${TMPDIR:-/tmp}/roots-install.XXXXXX")"

  say "Downloading Roots $tag for $target"
  for asset in "$archive" "$checksums"; do
    fetch --output "$work_dir/$asset" "$download_url/$asset" ||
      fail "could not download $asset from $download_url. Nothing was installed."
  done

  # The sums file lists every build. Keep only the line that names this download:
  # without that line, a passing check proves nothing about it.
  awk -v name="$archive" '
    { file = $2; sub(/^\*/, "", file); if (file == name) { print; found = 1 } }
    END { exit found ? 0 : 1 }
  ' "$work_dir/$checksums" >"$work_dir/expected.sha256" ||
    fail "$checksums does not list $archive. Nothing was installed."
  (cd "$work_dir" && verify_checksums expected.sha256) ||
    fail "checksum verification failed. Nothing was installed."

  tar -xzf "$work_dir/$archive" -C "$work_dir" roots ||
    fail "could not unpack $archive. Nothing was installed."

  mkdir -p "$install_dir"
  staged="$install_dir/.roots-install.$$"
  cp "$work_dir/roots" "$staged"
  chmod 755 "$staged"

  # Run the new program before it replaces anything, so a build that cannot
  # start on this machine leaves an existing install in place.
  expected_version="${tag#v}"
  actual_version="$("$staged" --version 2>/dev/null)" ||
    fail "the downloaded program did not run on this machine. Nothing was installed."
  [ "$actual_version" = "$expected_version" ] ||
    fail "the downloaded program reports version $actual_version, expected $expected_version. Nothing was installed."

  mv -f "$staged" "$install_dir/roots"
  staged=""

  say "Installed Roots $actual_version to $install_dir/roots"
  say "Roots is in beta."

  resolved="$(command -v roots 2>/dev/null || true)"
  if [ -z "$resolved" ]; then
    say "$install_dir is not on your PATH. Add this line to your shell startup file:"
    say "  export PATH=\"$install_dir:\$PATH\""
    say "Then open a new terminal."
  elif [ "$resolved" != "$install_dir/roots" ]; then
    say "Warning: another roots at $resolved comes first on your PATH and hides this install."
    say "Remove it, or put $install_dir earlier on your PATH."
  fi

  say "Next, type: roots setup"
}

roots_install
