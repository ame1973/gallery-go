#!/bin/sh
# Only for trusted, stable paths on the local Docker host. Compose run can
# create a missing bind source even with create_host_path: false in config.
set -eu
export LC_ALL=C

fail() {
    printf '%s\n' "Preview preflight: $1" >&2
    exit 1
}

check_path() {
    case "$1" in
        /|*[!a-zA-Z0-9_./-]*) fail 'Use simple absolute paths without spaces or special characters.' ;;
    esac
    [ -n "$1" ] && [ ! -L "$1" ] && [ "$(realpath -e -- "$1" 2>/dev/null)" = "$1" ] ||
        fail 'Use existing canonical absolute paths without symlinks.'
}

check_path "${GALLERYGO_SOURCE:-}"
check_path "${GALLERYGO_CONFIG:-}"
[ -d "$GALLERYGO_SOURCE" ] || fail 'Source directory required.'
[ -f "$GALLERYGO_CONFIG" ] || fail 'Configuration file required.'
case "$GALLERYGO_CONFIG" in
    "$GALLERYGO_SOURCE"/*) fail 'Store the configuration outside the source.' ;;
esac
gallery=$GALLERYGO_SOURCE/.gallerygo
[ -d "$gallery" ] && [ ! -L "$gallery" ] && [ "$(stat -c %a -- "$gallery")" = 500 ] ||
    fail 'Pre-provision a real .gallerygo directory with mode 0500.'
[ -f "$GALLERYGO_SOURCE/.mounted" ] && [ ! -L "$GALLERYGO_SOURCE/.mounted" ] ||
    fail 'Pre-provision a regular .mounted marker.'

export GALLERYGO_CHECKED_SOURCE="$GALLERYGO_SOURCE"
deploy=$(dirname -- "$0")
exec docker compose --env-file /dev/null -f "$deploy/compose.yaml" -f "$deploy/compose.previews.yaml" "$@"
