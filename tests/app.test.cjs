"use strict";
process.env.TZ = "Asia/Almaty";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../src/app.js"), "utf8");

function load() {
  const nodes = new Map();
  const node = tag => ({
    tagName: tag?.toUpperCase(), children: [], dataset: {}, value: "", textContent: "",
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, setAttribute() {}, focus() {}, close() {},
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
  });
  const sent = [];
  const window = { ipc: { postMessage: raw => sent.push(JSON.parse(raw)) } };
  const document = {
    createElement: node, createTextNode: text => text,
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, node());
      return nodes.get(id);
    },
  };
  const context = vm.createContext({ window, document });
  vm.runInContext(source, context);
  const call = (name, ...args) => {
    context.args = args;
    return vm.runInContext(`${name}(...args)`, context);
  };
  return { call, sent, el: document.getElementById, run: code => vm.runInContext(code, context) };
}

test("фильтры по умолчанию не ограничивают проекты", () => {
  const { run } = load();
  assert.equal(run("filterQuery(filterSettings)"), run("defaultJql"));
});

test("выход сбрасывает фильтры", () => {
  const { run, el } = load();
  run('filterSettings = { assignee: "any", statuses: ["1"], projects: ["PB"], priority: "High" }');
  el("filters").textContent = "Фильтры · 1";
  el("logout").onclick();
  assert.equal(run("filterQuery(filterSettings)"), run("defaultJql"));
  assert.equal(el("filters").textContent, "Фильтры");
});

test("поиск отличает JQL от обычного текста", () => {
  const { call } = load();
  for (const jql of [
    "project = PB", "assignee=currentUser()", 'summary ~ "vpn"', "status in (1, 2)", "status not in (Done)",
    "sprint in openSprints()", "resolution is EMPTY", "(project = PB OR project = PS)", "NOT status = Done",
    '"Epic Link" = PB-1', "cf[10010] > 5", "status was Open", "order by created",
  ]) assert.equal(call("looksLikeJql", jql), true, jql);
  for (const text of ["vpn не работает", "server is down", "server was down", "ошибка в отчёте", "log in failed", "order 15"]) {
    assert.equal(call("looksLikeJql", text), false, text);
  }
});

test("текст превращается в безопасный запрос", () => {
  const { call } = load();
  assert.equal(call("textQuery", "VPN: не работает?"), 'text ~ "vpn не работает" ORDER BY updated DESC, key DESC');
  assert.equal(call("textQuery", 'a" OR -b'), 'text ~ "a or b" ORDER BY updated DESC, key DESC');
  assert.equal(call("textQuery", "?!"), null);
});

test("форма поиска отправляет текст, JQL и ключ по-разному", () => {
  const { el, sent } = load();
  const search = value => {
    el("jql").value = value;
    el("query").onsubmit({ preventDefault() {} });
    return sent.at(-1);
  };
  assert.match(search("vpn не работает").jql, /^text ~ "vpn не работает"/);
  assert.equal(search("project = PB").jql, "project = PB");
  assert.deepEqual({ ...search("pb-7"), id: 0 }, { id: 0, action: "issue", key: "PB-7" });
});

test("дата и время переводятся между Jira и полем ввода", () => {
  const { call } = load();
  assert.equal(call("toLocalInput", "2026-12-01T10:00:00.000+0000"), "2026-12-01T15:00");
  assert.equal(call("toJiraDateTime", "2026-12-01T15:00"), "2026-12-01T10:00:00.000+0000");
  assert.equal(call("toLocalInput", null), "");
});

test("первый адрес в списке выбран, сохранённый токен не передаётся в интерфейс", () => {
  const { call, el, sent } = load();
  assert.equal(sent[0].action, "servers");
  call("showServers", {
    canRemember: true,
    servers: [{ url: "https://a.example/jira/", tokenSaved: true }, { url: "https://b.example/", tokenSaved: false }],
  });
  assert.equal(el("server").value, "https://a.example/jira/");
  assert.equal(el("server").children[0].textContent, "a.example/jira");
  assert.equal(el("remember").checked, true);
  assert.equal(el("token").value, "");
  el("connect").onsubmit({ preventDefault() {} });
  assert.deepEqual({ ...sent.at(-1), id: 0 }, {
    id: 0, action: "connect", server: "https://a.example/jira/", token: "", remember: true,
  });
});

test("без токена и без адреса запрос не уходит", () => {
  const { call, el, sent } = load();
  call("showServers", { canRemember: true, servers: [{ url: "https://b.example/", tokenSaved: false }] });
  const before = sent.length;
  el("connect").onsubmit({ preventDefault() {} });
  el("server").value = "";
  el("connect").onsubmit({ preventDefault() {} });
  assert.equal(sent.length, before);
});

test("избранные доски идут первыми и не повторяются", () => {
  const { call } = load();
  const board = (id, name) => ({ id, name });
  const groups = call("boardGroups", [board(2, "Scanners")], [board(1, "SBER"), board(2, "Scanners"), board(3, "Scanners_R7")], " scan ");
  assert.deepEqual(Array.from(groups.favorites, ({ id }) => id), [2]);
  assert.deepEqual(Array.from(groups.others, ({ id }) => id), [3]);
});

test("шаблон не стирает набранный текст", () => {
  const { call, run } = load();
  const [first, second] = run("commentTemplates.map(([, text]) => text)");
  assert.equal(run("commentTemplates.length"), 6);
  assert.equal(call("withTemplate", "", first), first);
  assert.equal(call("withTemplate", first, second), second);
  assert.equal(call("withTemplate", "Мой текст\n", first), `Мой текст\n\n${first}`);
});
