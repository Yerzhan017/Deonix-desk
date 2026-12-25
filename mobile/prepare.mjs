import { mkdir, readFile, writeFile } from "node:fs/promises";

const base = new URL("../src/", import.meta.url);
const dist = new URL("./dist/", import.meta.url);
const [html, script, dashboard, tempo] = await Promise.all([
  readFile(new URL("index.html", base), "utf8"),
  readFile(new URL("app.js", base), "utf8"),
  readFile(new URL("dashboard.js", base), "utf8"),
  readFile(new URL("tempo.js", base), "utf8"),
]);
await mkdir(dist, { recursive: true });
await writeFile(new URL("index.html", dist), html
  .replace("default-src 'none';", "default-src 'none'; connect-src ipc: http://ipc.localhost https://ipc.localhost; img-src blob:;")
  .replace("<body>", '<body class="mobile-client">')
  .replace("/* APP_SCRIPT */", () => script)
  .replace("/* DASHBOARD_SCRIPT */", () => dashboard)
  .replace("/* TEMPO_SCRIPT */", () => tempo));
