#!/bin/sh
# Собирает dist/DeonixDesk-<версия>-x64.msi в Linux. Нужны mingw-w64, wixl, msitools
# и цель x86_64-pc-windows-gnu.
#
# Для подписи задайте SIGN: команду, которая подписывает файл из первого
# аргумента на месте. Подписываются и программа, и установщик.
set -eu
cd "$(dirname "$0")/.."
target=${CARGO_TARGET_DIR:-target}
version=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)
sign() { if [ -n "${SIGN:-}" ]; then "$SIGN" "$1"; fi; }

cargo build --release --locked --target x86_64-pc-windows-gnu --target-dir "$target"
built=$target/x86_64-pc-windows-gnu/release
loader=$(ls -t "$built"/build/webview2-com-sys-*/out/x64/WebView2Loader.dll | head -1)
mkdir -p dist/files
cp "$built/jira-desk.exe" dist/files/DeonixDesk.exe
cp "$loader" dist/files/WebView2Loader.dll
sign dist/files/DeonixDesk.exe

msi=DeonixDesk-$version-x64.msi
wixl -a x64 -D Version="$version" -D Files=dist/files -o "dist/$msi" windows/installer.wxs
# Чего не умеет wixl, добавляем в готовый файл: сначала кодировку, потом окна.
msibuild "dist/$msi" -i windows/dialogs/_ForceCodepage.idt
set --
for table in windows/dialogs/[A-Z]*.idt; do set -- "$@" -i "$table"; done
while IFS= read -r query; do
  case $query in ''|--*) ;; *) set -- "$@" -q "$query" ;; esac
done < windows/dialogs/extra.sql
msibuild "dist/$msi" "$@"
sign "dist/$msi"
(cd dist && sha256sum "$msi" > "$msi.sha256")
echo "dist/$msi"
