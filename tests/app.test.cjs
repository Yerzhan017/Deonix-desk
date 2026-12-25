"use strict";
process.env.TZ = "Asia/Almaty";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const scripts = ["app.js", "dashboard.js", "tempo.js"].map(name => fs.readFileSync(path.join(__dirname, "../src", name), "utf8"));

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
  const window = { addEventListener() {}, ipc: { postMessage: raw => sent.push(JSON.parse(raw)) } };
  const document = {
    body: node("body"),
    addEventListener() {},
    createElement: node, createTextNode: text => text,
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, node());
      return nodes.get(id);
    },
  };
  const context = vm.createContext({ window, document, setTimeout, clearTimeout });
  for (const script of scripts) vm.runInContext(script, context);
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

test("выполненные задачи видны, только если отмечен такой статус", () => {
  const { run, call } = load();
  const query = changes => call("filterQuery", { ...run("defaultFilters()"), ...changes });
  assert.match(run("defaultJql"), /AND statusCategory != 3 ORDER BY/);
  assert.equal(query({ assignee: "any" }), "statusCategory != 3 ORDER BY updated DESC, key DESC");
  assert.equal(query({ statuses: ["10001"] }), "assignee = currentUser() AND status in (10001) ORDER BY updated DESC, key DESC");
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
    return sent.filter(({ action }) => action !== "permissions").at(-1);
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

test("источник гаджета читается из любых настроек Jira", () => {
  const { call } = load();
  const source = prefs => ({ ...call("gadgetSource", prefs) });
  assert.deepEqual(source({ filterId: "12" }), { filter: "12", jql: "filter = 12" });
  assert.deepEqual(source({ projectOrFilterId: "filter-13", id: "13", type: "filter" }), { filter: "13", jql: "filter = 13" });
  assert.deepEqual(source({ projectOrFilterId: "", id: "14", type: "filter" }), { filter: "14", jql: "filter = 14" });
  assert.deepEqual(source({ projectOrFilterId: "project-15" }), { jql: "project = 15" });
  assert.equal(call("gadgetSource", { projectOrFilterId: "" }), null);
  assert.equal(call("gadgetSource", { filterId: "1 OR project = X" }), null);
});

test("вид гаджета определяется по модулю", () => {
  const { call } = load();
  const kind = (module, spec = "", prefs = {}) => call("gadgetKind", { module, spec, prefs });
  assert.equal(kind("jira-dashboard-items/filter-results"), "issues");
  assert.equal(kind("jira-dashboard-items/stats"), "stats");
  assert.equal(kind("jira-dashboard-items/two-dimensional-stats"), "matrix");
  assert.equal(kind("jira-dashboard-items/createdvsresolved"), "trend");
  assert.equal(kind("", "rest/gadgets/1.0/g/com.atlassian.jira.gadgets:recently-created-chart-gadget/gadgets/recently-created-gadget.xml"), "recent");
  assert.equal(kind("vendor/chart"), null);
});

test("подсчёт по полю даёт условия для перехода к задачам", () => {
  const { call } = load();
  const issue = fields => ({ fields });
  const ann = { name: "ann", key: "JIRAUSER1", displayName: "Анна" };
  const people = call("countBy", [issue({ assignee: ann }), issue({ assignee: null }), issue({ assignee: ann })], "assignee");
  assert.deepEqual(Array.from(people, ({ label, count, clause }) => [label, count, clause]), [
    ["Анна", 2, 'assignee = "ann"'], ["Не назначен", 1, "assignee IS EMPTY"],
  ]);
  const custom = call("countBy", [issue({ customfield_7: [{ id: "1", value: 'Банк "А"' }, { id: "2", value: "Б" }] })], "customfield_7");
  assert.equal(custom.find(({ label }) => label !== "Б").clause, 'cf[7] = "Банк \\"А\\""');
  const groups = call("topGroups", Array.from({ length: 13 }, (_, i) => ({ key: String(i), label: String(i), count: 1 })));
  assert.equal(groups.length, 11);
  assert.equal(groups.at(-1).count, 3);
});

test("даты раскладываются по неделям с понедельника", () => {
  const { call, run } = load();
  const now = run("new Date(2026, 11, 24, 12)");
  const rows = call("buckets", [["2026-12-20T20:00:00.000+0000", "2026-12-22T10:00:00.000+0000"], []], "weekly", 14, now);
  assert.deepEqual(Array.from(rows, ({ start, counts }) => [start.getDate(), counts[0]]), [[7, 0], [14, 0], [21, 2]]);
});

test("условие добавляется к запросу без потери скобок", () => {
  const { call } = load();
  assert.equal(call("andJql", "a = 1 OR b = 2 ORDER BY key", "c = 3"), "(a = 1 OR b = 2) AND c = 3");
  assert.equal(call("andJql", 'summary ~ "order by" ORDER BY key'), 'summary ~ "order by"');
});

test("инструкция по токену открывает страницу выбранной Jira", async () => {
  const { call, el, sent } = load();
  call("showServers", { canRemember: true, servers: [
    { url: "https://a.example/", tokenSaved: true }, { url: "https://b.example/", tokenSaved: false },
  ] });
  el("server").value = "https://b.example/";
  el("server").onchange();
  el("open-token-page").onclick();
  assert.deepEqual({ ...sent.at(-1), id: 0 }, { id: 0, action: "open_token_page", server: "https://b.example/" });
  el("server").value = el("new-server").value = "";
  const before = sent.length;
  el("open-token-page").onclick();
  assert.equal(sent.length, before);
});

test("на главную сами попадают закрытые за 4 недели и открытые по исполнителям", async () => {
  const { call } = load();
  const stats = (prefs, module = "jira-dashboard-items/stats") => ({ module, spec: "", title: "x", prefs: { statType: "assignees", ...prefs } });
  const closed = stats({ projectOrFilterId: "filter-1", name: "Kazakhstan_closed_4_weeks_NEW" });
  const open = stats({ projectOrFilterId: "filter-2" });
  const asked = [];
  const ask = async (action, args) => {
    asked.push(action + (args?.dashboard ?? args?.filter ?? ""));
    if (action === "dashboards") return { dashboards: [{ id: "1", name: "KPI" }, { id: "2", name: "Tech_support_Kazakhstan" }] };
    if (action === "filter") return { name: "ICSKZ PB Common Incident KZ Team" };
    return { gadgets: [stats({ ...closed.prefs, statType: "priorities" }), closed, stats(closed.prefs, "jira-dashboard-items/piechart"), open] };
  };
  assert.deepEqual([...await call("findHomeGadgets", ask)], [closed, open]);
  assert.deepEqual(asked, ["dashboards", "dashboard2", "filter2"]);
});

test("время понимается в разных записях", () => {
  const { call } = load();
  const minutes = { "1ч 30м": 90, "1h30m": 90, "1:30": 90, "1,5": 90, "2": 120, "45 мин": 45, "2 часа": 120, "0.25ч": 15, "0": 0 };
  for (const [text, expected] of Object.entries(minutes)) assert.equal(call("parseTime", text), expected * 60, text);
  for (const text of ["", "час", "1ч abc", "1:75", "-1", "1д"]) assert.equal(call("parseTime", text), null, text);
  assert.equal(call("duration", 5400), "1ч 30м");
  assert.equal(call("duration", 0), "0ч");
});

test("табель складывает записи по задачам и дням", () => {
  const { call } = load();
  const entry = (key, day, seconds) => ({ issue: { key, summary: key }, started: `${day} 00:00:00.000`, timeSpentSeconds: seconds });
  const { rows, totals, total } = call("sheetRows", [
    entry("PB-10", "2026-12-01", 3600), entry("PB-9", "2026-12-01", 1800), entry("PB-10", "2026-12-01", 1800), entry("PB-10", "2026-12-02", 7200),
  ]);
  assert.deepEqual(Array.from(rows, row => [row.key, row.total]), [["PB-9", 1800], ["PB-10", 12600]]);
  assert.equal(rows[1].days["2026-12-01"].seconds, 5400);
  assert.deepEqual({ ...totals }, { "2026-12-01": 7200, "2026-12-02": 7200 });
  assert.equal(total, 14400);
});

test("выходные и праздники берутся из графика, без него считаются по календарю", () => {
  const { call, run } = load();
  const month = run("new Date(2026, 11, 1)");
  const plain = call("sheetDays", month, null);
  assert.equal(plain.length, 31);
  assert.match(plain[4].className, /off/);
  assert.doesNotMatch(plain[3].className, /off/);
  const days = call("sheetDays", month, { days: [
    { date: "2026-12-05", type: "WORKING_DAY" }, { date: "2026-12-16", type: "HOLIDAY", holiday: { name: "День независимости" } },
  ] });
  assert.doesNotMatch(days[4].className, /off/);
  assert.match(days[15].className, /holiday/);
  assert.equal(days[15].title, "16.12.2026, День независимости");
});

test("периоды табеля идут от новых к старым, дата понимается в обоих видах", () => {
  const { call, run } = load();
  assert.equal(call("tempoDate", { year: 2026, monthOfYear: 1, dayOfMonth: 5 }), "2026-01-05");
  assert.equal(call("tempoDate", 5), null);
  const day = shift => { const date = new Date(); date.setDate(date.getDate() + shift); return call("isoDate", date); };
  const item = (from, to, status) => ({ status, workedSeconds: 7200, requiredSeconds: 3600, period: { dateFrom: from, dateTo: to } });
  const periods = call("readPeriods", [item(day(-9), day(-3), "approved"), item(day(-2), day(4), "ready_to_submit"), { status: "open" }]);
  assert.deepEqual(Array.from(periods, ({ current, status }) => [current, status]), [[true, "ready_to_submit"], [false, "approved"]]);
  assert.deepEqual(Array.from(periods, run("canSubmit")), [true, false]);
});

test("ключ задачи берётся из начала строки", () => {
  const { call } = load();
  assert.equal(call("issueKey", "pb-12 · Название"), "PB-12");
  for (const text of ["Название PB-12", "PB-12-3", "PB", ""]) assert.equal(call("issueKey", text), null, text);
});
