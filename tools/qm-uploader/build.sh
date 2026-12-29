#!/usr/bin/env sh
# Build the officer uploader and the raider installer for Windows, macOS
# (Apple Silicon) and Linux.
# Usage: sh tools/qm-uploader/build.sh OUTPUT_DIR
# The version comes from tools/qm-uploader/VERSION. The files are named
# qm-uploader-<version>-<os>-<arch>[.exe] and qm-installer-<version>-<os>-<arch>[.exe].
# Unsigned builds use the same bytes for each run with the same Go toolchain.
set -eu
export TZ=UTC
cd "$(dirname "$0")"

if [ "$#" -ne 1 ]; then
    printf '%s\n' 'Usage: sh tools/qm-uploader/build.sh OUTPUT_DIR' >&2
    exit 2
fi

mkdir -p "$1"
output=$(cd "$1" && pwd)
version=$(tr -d ' \n\r' < VERSION)

case "$version" in
    [0-9]*.[0-9]*.[0-9]*) ;;
    *) printf 'VERSION must look like 1.2.3, not "%s"\n' "$version" >&2; exit 1 ;;
esac

export CGO_ENABLED=0
flags="-buildid= -X tigerteam.gg/qm-uploader/internal/version.Version=$version"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
mkdir "$work/build" "$work/source"
# Keep the Windows objects outside the checkout so builds can run together.
cp -R go.mod main.go cmd internal "$work/source/"
[ ! -f go.sum ] || cp go.sum "$work/source/"
GOOS= GOARCH= go run ./cmd/gen-winres "$work/source" "$version"

for program in qm-uploader qm-installer; do
    package=.
    [ "$program" = qm-installer ] && package=./cmd/qm-installer

    for target in windows/amd64 darwin/arm64 linux/amd64; do
        os=${target%/*}
        arch=${target#*/}
        name="$program-$version-$os-$arch"
        if [ "$os" = windows ]; then
            name="$name.exe"
            # Omit DWARF (-w) while keeping the COFF symbol table (no -s) for Windows release checks.
            GOOS=$os GOARCH=$arch go -C "$work/source" build -trimpath -buildvcs=false -ldflags "-w $flags" -o "$work/build/$name" "$package"
        else
            GOOS=$os GOARCH=$arch go build -trimpath -buildvcs=false -ldflags "-s -w $flags" -o "$work/build/$name" "$package"
        fi
        printf 'built %s\n' "$name"
    done
done

sh sign-windows.sh "$work/build/"*-windows-*.exe
(cd "$work/build" && sha256sum "qm-uploader-$version-"* "qm-installer-$version-"* > SHA256SUMS)
mv "$work/build/"* "$output/"
cat "$output/SHA256SUMS"
