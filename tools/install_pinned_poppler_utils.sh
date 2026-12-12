#!/usr/bin/env bash
# Installs the pinned poppler-utils package (pdftotext) used by first-class
# calendar extraction, tolerating two GitHub-hosted runner apt failures:
#
# 1. packages.microsoft.com returning 403 or losing its signature. That
#    third-party list fails the whole `apt-get update` even when the Ubuntu
#    mirrors are healthy. poppler-utils comes from Ubuntu, so every
#    packages.microsoft.com source is disabled before the first update.
# 2. A transient Azure mirror DNS outage. `apt-get update` can exit 0 even
#    when the default mirror can't be resolved (it warns and keeps whatever
#    index it already has), so the real failure often shows up at install
#    time. This checks both steps for that signature and rewrites apt's
#    sources to archive.ubuntu.com / security.ubuntu.com before retrying.
#
# Fails loudly if every attempt is exhausted.
# Self-check: tools/install_pinned_poppler_utils.sh --self-test
set -euo pipefail

: "${POPPLER_APT_SOURCES_DIR:=/etc/apt/sources.list.d}"

mirror_failure_pattern='azure\.(archive|security)\.ubuntu\.com|Temporary failure resolving'
mirror_fallback_applied=0

using_test_apt() {
  [ -n "${POPPLER_APT_GET:-}" ]
}

apt_get() {
  if using_test_apt; then
    "$POPPLER_APT_GET" "$@"
  else
    sudo apt-get "$@"
  fi
}

move_file() {
  if using_test_apt; then
    mv "$1" "$2"
  else
    sudo mv "$1" "$2"
  fi
}

source_mentions_microsoft() {
  local path="$1"
  if [ -r "$path" ]; then
    grep -q 'packages.microsoft.com' "$path"
    return
  fi
  if ! using_test_apt; then
    sudo grep -q 'packages.microsoft.com' "$path"
    return
  fi
  return 1
}

# Runner images ship Microsoft product lists (microsoft-prod, azure-cli, and
# newer names). A 403 from any of them aborts update. None of them provide
# poppler-utils, so drop the whole list file. Renaming off `.list` / `.sources`
# is enough: apt only reads those suffixes.
disable_unneeded_microsoft_sources() {
  local path
  [ -d "$POPPLER_APT_SOURCES_DIR" ] || return 0
  for path in "$POPPLER_APT_SOURCES_DIR"/*; do
    [ -f "$path" ] || continue
    case "$path" in
      *.disabled) continue ;;
    esac
    if source_mentions_microsoft "$path"; then
      echo "Disabling packages.microsoft.com apt source before update (not required for poppler-utils): $path" >&2
      move_file "$path" "${path}.disabled"
    fi
  done
}

retry() {
  local attempt
  for attempt in 1 2 3; do
    if "$@"; then
      return 0
    fi
    echo "Attempt $attempt/3 of '$*' failed" >&2
    sleep $((attempt * 5))
  done
  return 1
}

fall_back_to_default_mirrors() {
  if [ "$mirror_fallback_applied" -eq 1 ]; then
    return 0
  fi
  mirror_fallback_applied=1
  echo "Default apt mirror unreachable; switching to archive.ubuntu.com / security.ubuntu.com" >&2
  local rewrite='s#https?://azure\.archive\.ubuntu\.com/ubuntu#http://archive.ubuntu.com/ubuntu#g; s#https?://azure\.security\.ubuntu\.com/ubuntu#http://security.ubuntu.com/ubuntu#g'
  local path
  for path in /etc/apt/apt-mirrors.txt /etc/apt/sources.list.d/ubuntu.sources /etc/apt/sources.list; do
    if [ -f "$path" ]; then
      sudo sed -E -i "$rewrite" "$path"
    fi
  done
}

install_pinned_poppler() {
  local codename="$1"
  local pkg
  case "$codename" in
    noble) pkg="poppler-utils=24.02.0-1ubuntu9.11" ;;
    jammy) pkg="poppler-utils=22.02.0-2ubuntu0.15" ;;
    *)
      echo "Unsupported runner suite '${codename:-unknown}' for pinned poppler-utils (expected noble or jammy)" >&2
      return 1
      ;;
  esac

  disable_unneeded_microsoft_sources

  local update_log install_log update_status install_status
  update_log="$(mktemp)"
  install_log="$(mktemp)"

  set +e
  apt_get update 2>&1 | tee "$update_log"
  update_status="${PIPESTATUS[0]}"
  set -e

  if [ "$update_status" -ne 0 ] || grep -qiE "$mirror_failure_pattern" "$update_log"; then
    if grep -qiE "$mirror_failure_pattern" "$update_log"; then
      fall_back_to_default_mirrors
    fi
    if ! retry apt_get update; then
      echo "apt-get update failed after retries" >&2
      rm -f "$update_log" "$install_log"
      return 1
    fi
  fi

  set +e
  apt_get install -y "$pkg" 2>&1 | tee "$install_log"
  install_status="${PIPESTATUS[0]}"
  set -e

  if [ "$install_status" -ne 0 ]; then
    if [ "$mirror_fallback_applied" -eq 0 ] && grep -qiE "$mirror_failure_pattern" "$install_log"; then
      fall_back_to_default_mirrors
      retry apt_get update
    fi
    if ! retry apt_get install -y "$pkg"; then
      echo "apt-get install -y $pkg failed after retries" >&2
      rm -f "$update_log" "$install_log"
      return 1
    fi
  fi

  rm -f "$update_log" "$install_log"
}

self_test() {
  local tmp sources fake
  tmp="$(mktemp -d)"
  # Expand the path now. The trap runs after this function returns, when the
  # local variable is already gone (`set -u` would otherwise abort the exit).
  trap "rm -rf $(printf '%q' "$tmp")" EXIT
  sources="$tmp/sources.list.d"
  mkdir -p "$sources"
  printf '%s\n' 'deb [arch=amd64] https://packages.microsoft.com/ubuntu/24.04/prod noble main' > "$sources/microsoft-prod.list"
  printf '%s\n' 'Types: deb' 'URIs: https://packages.microsoft.com/repos/azure-cli/' 'Suites: noble' > "$sources/azure-cli.sources"
  printf '%s\n' 'Types: deb' 'URIs: http://archive.ubuntu.com/ubuntu' > "$sources/ubuntu.sources"
  : > "$tmp/apt.log"
  fake="$tmp/apt-get"
  cat > "$fake" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >> "$POPPLER_APT_LOG"
if [ "$1" = "update" ]; then
  for source in "$POPPLER_APT_SOURCES_DIR"/*; do
    case "$source" in
      *.disabled) continue ;;
    esac
    if [ -f "$source" ] && grep -q 'packages.microsoft.com' "$source"; then
      echo "E: Failed to fetch https://packages.microsoft.com/ubuntu/24.04/prod/dists/noble/InRelease  403  Forbidden" >&2
      echo "E: The repository 'https://packages.microsoft.com/ubuntu/24.04/prod noble InRelease' is no longer signed." >&2
      exit 1
    fi
  done
fi
exit 0
EOF
  chmod +x "$fake"
  POPPLER_APT_SOURCES_DIR="$sources"
  POPPLER_APT_GET="$fake"
  POPPLER_APT_LOG="$tmp/apt.log"
  export POPPLER_APT_SOURCES_DIR POPPLER_APT_GET POPPLER_APT_LOG
  install_pinned_poppler noble
  [ ! -f "$sources/microsoft-prod.list" ]
  [ -f "$sources/microsoft-prod.list.disabled" ]
  [ ! -f "$sources/azure-cli.sources" ]
  [ -f "$sources/azure-cli.sources.disabled" ]
  [ -f "$sources/ubuntu.sources" ]
  grep -qx 'update' "$tmp/apt.log"
  grep -qx 'install -y poppler-utils=24.02.0-1ubuntu9.11' "$tmp/apt.log"
  echo "install_pinned_poppler_utils self-test ok"
}

if [ "${1:-}" = "--self-test" ]; then
  self_test
  exit 0
fi

. /etc/os-release
install_pinned_poppler "${VERSION_CODENAME:-}"
command -v pdftotext >/dev/null
pdftotext -v
