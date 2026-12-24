import { cp, readFile, writeFile } from "node:fs/promises";

const file = new URL("src-tauri/gen/android/app/build.gradle.kts", import.meta.url);
const original = await readFile(file, "utf8");
if (!/^\s*compileSdk\s*=\s*\d+/m.test(original) || !/^\s*targetSdk\s*=\s*\d+/m.test(original)) {
  throw new Error("Run tauri android init with the supported CLI before configuring Android.");
}
let configured = original
  .replace(/^(\s*compileSdk\s*=\s*)\d+/m, (_, prefix) => prefix + "36")
  .replace(/^(\s*targetSdk\s*=\s*)\d+/m, (_, prefix) => prefix + "36")
  .replace(/^[\t ]*jniLibs\.keepDebugSymbols\.add\(.*\)[\t ]*\r?\n/gm, "");
if (!/^\s*ndkVersion\s*=/m.test(configured)) {
  const eol = configured.includes("\r\n") ? "\r\n" : "\n";
  configured = configured.replace(/^(\s*compileSdk\s*=\s*36)/m, `$1${eol}    ndkVersion = "27.2.12479018"`);
}
if (configured !== original) await writeFile(file, configured);

await cp(
  new URL("android-icons/", import.meta.url),
  new URL("src-tauri/gen/android/app/src/main/res/", import.meta.url),
  { recursive: true },
);
