"use strict";

// Рабочие столы Jira. Состав и настройки гаджетов приходят из Jira,
// а цифры считаются здесь по обычному поиску задач.

const chartColors = ["#566723", "#2d4d74", "#763229", "#89702e", "#423350", "#8a5567", "#5a5a5a", "#4f3c2e", "#8c572b", "#39667d"];
const otherColor = "#87404d";
const createdColor = "#f79084";
const resolvedColor = "#b3df72";
const issueLimit = 5000;
const statFields = {
  assignees: "assignee", reporter: "reporter", reporters: "reporter", creator: "creator", priorities: "priority",
  statuses: "status", issuetype: "issuetype", project: "project", resolution: "resolution", labels: "labels",
  components: "components", allVersion: "versions", version: "versions", allFixfor: "fixVersions", fixfor: "fixVersions",
};
const columnTitles = {
  issuetype: "Тип", issuekey: "Код", summary: "Тема", priority: "Приоритет", status: "Статус", assignee: "Исполнитель",
  reporter: "Автор", updated: "Обновлено", created: "Создано", resolutiondate: "Дата решения", duedate: "Срок",
};
const defaultColumns = ["issuetype", "issuekey", "summary", "priority", "status", "assignee"];

let dashboards = null;
let currentDashboard = null;
let dashboardRun = 0;
let fieldNames = null;
let homeRun = 0;
let homeGadgets = [];

// Эти гаджеты попадают на главную сами, пока пользователь не выбрал другие.
const homeDefaults = ["kazakhstan closed 4 weeks new", "icskz pb common incident kz team"];

const quoteJql = value => '"' + String(value).replace(/[\\"]/g, char => "\\" + char) + '"';

function splitOrder(jql) {
  const tokens = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\bORDER\s+BY\b/gi;
  for (const match of jql.matchAll(tokens)) {
    if (/^ORDER/i.test(match[0])) return [jql.slice(0, match.index).trim(), jql.slice(match.index)];
  }
  return [jql.trim(), ""];
}

function andJql(base, ...terms) {
  const [query] = splitOrder(base);
  return [query && terms.length ? `(${query})` : query, ...terms].filter(Boolean).join(" AND ");
}

function jqlField(field) {
  const custom = /^customfield_(\d+)$/.exec(field);
  if (custom) return `cf[${custom[1]}]`;
  return { versions: "affectedVersion", fixVersions: "fixVersion", components: "component", resolutiondate: "resolved" }[field] ?? field;
}

/** Откуда гаджет берёт задачи: { filter } или { jql }. */
function gadgetSource(prefs) {
  const raw = prefs.projectOrFilterId || prefs.filterId || (prefs.id && prefs.type ? `${prefs.type}-${prefs.id}` : "");
  const [, kind, id] = /^(?:(filter|project|jql)-)?(.+)$/s.exec(raw) ?? [];
  if (!id) return null;
  if (kind === "jql") return { jql: id };
  if (!/^\d+$/.test(id)) return null;
  return kind === "project" ? { jql: `project = ${id}` } : { filter: id, jql: `filter = ${id}` };
}

function gadgetKind(gadget) {
  const name = `${gadget.module} ${gadget.spec}`.toLowerCase();
  const known = [
    [/two-dimensional/, "matrix"], [/filter-results/, "issues"], [/assigned-to-me/, "assigned"],
    [/created-?vs-?resolved/, "trend"], [/recently-?created/, "recent"],
    [/jira-dashboard-items\/stats|stats-gadget/, "stats"], [/piechart/, "pie"],
  ].find(([pattern]) => pattern.test(name));
  if (known) return known[1];
  // Чужой гаджет с понятными настройками рисуем как круговую диаграмму.
  return gadget.prefs.statType && gadgetSource(gadget.prefs) ? "pie" : null;
}

function statField(type) {
  return statFields[type] ?? type;
}

function fieldTitle(field) {
  return columnTitles[field] ?? fieldNames?.[field] ?? field;
}

/** Подпись значения и условие JQL, которое его выбирает. */
function describeValue(field, value) {
  const name = jqlField(field);
  if (value == null || value === "") {
    const label = field === "assignee" ? "Не назначен" : field === "resolution" ? "Не решено" : "Нет";
    return { key: "", label, clause: `${name} IS EMPTY` };
  }
  if (typeof value !== "object") return { key: String(value), label: String(value), clause: `${name} = ${quoteJql(value)}` };
  if (value.child) {
    const pair = [value.value, value.child.value];
    return { key: pair.join("\n"), label: pair.join(" — "), clause: `${name} in cascadeOption(${pair.map(quoteJql).join(", ")})` };
  }
  const label = value.displayName ?? value.name ?? value.value ?? value.key ?? "—";
  const byId = ["status", "priority", "issuetype", "resolution", "project"].includes(field) && value.id;
  const wire = byId ? value.id : value.displayName ? value.name ?? value.key : value.name ?? value.value ?? value.key;
  return { key: String(value.id ?? value.key ?? wire), label, clause: `${name} = ${byId ? wire : quoteJql(wire)}` };
}

function fieldValues(issue, field) {
  const value = issue.fields?.[field];
  if (!Array.isArray(value)) return [value];
  return value.length ? value : [null];
}

function countBy(issues, field, { sortBy = "total", descending = true } = {}) {
  const groups = new Map();
  for (const issue of issues) {
    for (const value of fieldValues(issue, field)) {
      const item = describeValue(field, value);
      const group = groups.get(item.key) ?? { ...item, count: 0 };
      group.count++;
      groups.set(item.key, group);
    }
  }
  const natural = (a, b) => field === "priority" ? Number(a.key) - Number(b.key) : a.label.localeCompare(b.label, "ru");
  const sign = descending ? -1 : 1;
  return [...groups.values()].sort((a, b) => sortBy === "natural"
    ? sign * natural(a, b)
    : sign * (a.count - b.count) || a.label.localeCompare(b.label, "ru"));
}

function topGroups(groups, limit = chartColors.length) {
  if (groups.length <= limit) return groups;
  const rest = groups.slice(limit);
  return [...groups.slice(0, limit), { key: null, label: "Другое…", count: rest.reduce((sum, { count }) => sum + count, 0) }];
}

function periodStart(date, period) {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  if (period === "hourly") start.setHours(date.getHours());
  if (period === "weekly") start.setDate(start.getDate() - (start.getDay() + 6) % 7);
  if (["monthly", "quarterly", "yearly"].includes(period)) start.setDate(1);
  if (period === "quarterly") start.setMonth(start.getMonth() - start.getMonth() % 3);
  if (period === "yearly") start.setMonth(0);
  return start;
}

function nextPeriod(date, period) {
  const next = new Date(date);
  if (period === "hourly") next.setHours(next.getHours() + 1);
  else if (period === "weekly") next.setDate(next.getDate() + 7);
  else if (period === "monthly") next.setMonth(next.getMonth() + 1);
  else if (period === "quarterly") next.setMonth(next.getMonth() + 3);
  else if (period === "yearly") next.setFullYear(next.getFullYear() + 1);
  else next.setDate(next.getDate() + 1);
  return next;
}

/** Раскладывает даты по периодам за последние days дней. */
function buckets(lists, period, days, now = new Date()) {
  const first = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
  const rows = [];
  for (let at = periodStart(first, period); at <= now && rows.length < 800; at = nextPeriod(at, period)) {
    rows.push({ start: at, counts: lists.map(() => 0) });
  }
  const index = new Map(rows.map((row, i) => [row.start.getTime(), i]));
  lists.forEach((dates, list) => {
    for (const text of dates) {
      const row = rows[index.get(periodStart(parseDate(text), period).getTime())];
      if (row) row.counts[list]++;
    }
  });
  return rows;
}

function node(tag, className, ...children) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.append(...children);
  return element;
}

function svg(tag, attributes, ...children) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  element.append(...children);
  return element;
}

const hint = text => svg("title", {}, text);

function showView(name) {
  el("workspace").hidden = el("home").hidden = name !== "tasks";
  el("dashboard").hidden = name !== "dashboard";
  el("timesheet").hidden = name !== "timesheet";
  document.body.classList.toggle("on-dashboard", name !== "tasks");
  for (const [id, view] of [["mine", "tasks"], ["dashboards", "dashboard"], ["timesheet-open", "timesheet"]]) {
    el(id).setAttribute("aria-pressed", String(view === name));
  }
}

const listLink = (label, title, jql) => {
  const link = button(label, () => {
    setList(title, { jql });
    el("workspace").scrollIntoView({ block: "start", behavior: calmMotion() ? "auto" : "smooth" });
  });
  link.className = "link";
  return link;
};

const issueLink = (label, key) => {
  const link = button(label, () => loadIssue(key));
  link.className = "link";
  return link;
};

function priorityMark(name) {
  const [path, color] = /блок|block|highest|критич|critical|наивысш/i.test(name) ? ["M3 11l5-4 5 4M3 7l5-4 5 4", "#ff6961"]
    : /высок|high|major/i.test(name) ? ["M3 10l5-4 5 4", "#ff6961"]
    : /средн|medium/i.test(name) ? ["M3 6h10M3 10h10", "#ffab00"]
    : /низк|low|minor|trivial/i.test(name) ? ["M3 6l5 4 5-4", "#4c9aff"] : [];
  if (!path) return null;
  return svg("svg", { width: 16, height: 14, viewBox: "0 0 16 14", fill: "none", stroke: color, "stroke-width": 2, "stroke-linecap": "round", "aria-hidden": "true" }, svg("path", { d: path }));
}

function typeMark(name) {
  const [letter, color] = /инцидент|incident/i.test(name) ? ["!", "#e07a10"]
    : /ошибк|bug|дефект/i.test(name) ? ["●", "#d6402b"]
    : /уязв|vuln|проблем|problem/i.test(name) ? ["≈", "#d6402b"]
    : /вопрос|question|запрос|request|обращени/i.test(name) ? ["?", "#1f845a"]
    : /истори|story|улучш|improve/i.test(name) ? ["▲", "#4c8f2f"]
    : [name.trim().charAt(0).toUpperCase(), "#2d5fa8"];
  const mark = node("span", "type-mark", letter);
  mark.style.background = color;
  mark.title = name;
  mark.setAttribute("role", "img");
  mark.setAttribute("aria-label", name);
  return mark;
}

/** Поле SLA из Jira Service Management. */
function slaCell(value) {
  const cycle = value.ongoingCycle ?? value.completedCycles?.at(-1);
  if (!cycle?.goalDuration) return null;
  const done = !value.ongoingCycle;
  const spent = Math.min(Math.max((cycle.elapsedTime?.millis ?? 0) / (cycle.goalDuration.millis || 1), 0), 1);
  const bar = node("div", `sla${cycle.breached ? " breached" : ""}`, node("span", "", `${cycle.goalDuration.friendly ?? ""}`));
  const track = node("i");
  const fill = node("b");
  fill.style.width = `${Math.round(spent * 100)}%`;
  track.append(fill);
  bar.append(track);
  const state = cycle.breached ? "нарушен" : done ? "выполнен" : "идёт";
  bar.title = `${value.name ?? "SLA"}: ${state}, осталось ${cycle.remainingTime?.friendly ?? "—"}`;
  return node("div", "sla-row", bar, node("span", "", done ? cycle.breached ? "✕" : "✓" : ""));
}

function cell(column, issue) {
  if (column === "issuekey") return issueLink(issue.key, issue.key);
  if (column === "summary") return node("div", "summary-cell", issueLink(issue.fields.summary ?? "", issue.key));
  const value = issue.fields[column];
  if (value == null || (Array.isArray(value) && !value.length)) return "—";
  if (column === "priority") {
    const mark = priorityMark(value.name);
    if (!mark) return value.name;
    const icon = node("span", "priority", mark);
    icon.title = value.name;
    icon.setAttribute("role", "img");
    icon.setAttribute("aria-label", value.name);
    return icon;
  }
  if (column === "issuetype") return typeMark(value.name ?? "?");
  if (column === "status") {
    const category = value.statusCategory?.key;
    return node("span", `chip${["indeterminate", "done"].includes(category) ? ` ${category}` : ""}`, value.name);
  }
  if (typeof value === "string" && /^\d{4}-\d\d-\d\d(T|$)/.test(value)) {
    const date = value.length === 10 ? new Date(`${value}T00:00`) : parseDate(value);
    const text = node("span", "nowrap", date.toLocaleDateString("ru-RU"));
    text.title = value.length === 10 ? "" : date.toLocaleString("ru-RU");
    return text;
  }
  if (typeof value !== "object") return String(value);
  const items = Array.isArray(value) ? value : [value];
  const sla = slaCell(items.at(-1));
  if (sla) return sla;
  const labels = items.map(item => describeValue(column, item).label);
  if (labels.every(label => label !== "—")) return labels.join(", ");
  const unknown = node("span", "muted", "данные дополнения");
  unknown.title = JSON.stringify(value).slice(0, 600);
  return unknown;
}

function table(headers, rows, className = "") {
  const head = node("tr", "", ...headers.map(header => node("th", "", header)));
  const body = rows.map(row => node("tr", "", ...row.map(item => node("td", "", item))));
  return node("div", "table-scroll", node("table", className, node("thead", "", head), node("tbody", "", ...body)));
}

const nothing = () => node("p", "muted", "Соответствующих задач не найдено.");
const partial = data => data.total > data.issues.length
  ? [node("p", "muted", `Посчитано по первым ${data.issues.length} задачам из ${data.total}.`)] : [];

async function drawIssues(ask, prefs, source) {
  const columns = (prefs.columnNames ?? "").split("|").filter(name => name && !name.startsWith("--"));
  const shown = columns.length ? columns : defaultColumns;
  const sort = /^([\w-]+):(ASC|DESC)/i.exec(prefs.sortBy ?? "");
  const jql = sort ? `${andJql(source.jql)} ORDER BY ${jqlField(sort[1])} ${sort[2].toUpperCase()}` : source.ordered ?? source.jql;
  const limit = Math.min(Math.max(Number(prefs.num) || 10, 1), 50);
  const data = await ask("search", { jql, fields: ["summary", ...shown].join(","), limit });
  if (!data.issues.length) return [nothing()];
  const link = listLink(data.total > data.issues.length ? `Показать все (${data.total})` : `Всего задач: ${data.total}`, source.name, jql);
  return [table(shown.map(fieldTitle), data.issues.map(issue => shown.map(column => cell(column, issue))), "issue-table"), link];
}

async function drawStats(ask, prefs, source) {
  const field = statField(prefs.statType);
  const base = prefs.includeResolvedIssues === "false" ? andJql(source.jql, "resolution IS EMPTY") : source.jql;
  const data = await ask("search", { jql: base, fields: field, limit: issueLimit });
  if (!data.issues.length) return [nothing()];
  const groups = countBy(data.issues, field, { sortBy: prefs.sortBy, descending: prefs.sortDirection !== "asc" });
  const total = data.issues.length;
  const rows = groups.map(({ label, clause, count }) => {
    const percent = Math.round(count / total * 100);
    const fill = node("b");
    fill.style.width = `${percent}%`;
    const title = `${source.name}: ${label}`;
    const mark = field === "priority" ? priorityMark(label) : null;
    return [
      node("span", "priority", ...(mark ? [mark] : []), listLink(label, title, andJql(base, clause))),
      listLink(String(count), title, andJql(base, clause)),
      node("div", "share", node("i", "", fill), node("span", "", `${percent}%`)),
    ];
  });
  rows.push(["Всего задач", listLink(String(data.total), source.name, base), ""]);
  return [table([fieldTitle(field), "Количество", "Доля"], rows, "stats-table"), ...partial(data)];
}

function donut(groups, total) {
  const picture = svg("svg", { viewBox: "0 0 200 200", class: "donut", role: "img", "aria-label": groups.map(({ label, count }) => `${label}: ${count}`).join(", ") });
  let from = 0;
  groups.forEach(({ label, count, color }) => {
    const part = count / total;
    const point = (turn, radius) => {
      const angle = turn * 2 * Math.PI - Math.PI / 2;
      return `${(100 + radius * Math.cos(angle)).toFixed(3)} ${(100 + radius * Math.sin(angle)).toFixed(3)}`;
    };
    // Полный круг одной дугой не рисуется.
    const to = from + Math.min(part, 0.99999);
    const big = part > 0.5 ? 1 : 0;
    const d = `M${point(from, 98)}A98 98 0 ${big} 1 ${point(to, 98)}L${point(to, 38)}A38 38 0 ${big} 0 ${point(from, 38)}Z`;
    picture.append(svg("path", { d, fill: color, class: groups.length > 1 ? "slice" : "" }, hint(`${label}: ${count} (${Math.round(part * 100)}%)`)));
    from += part;
  });
  return picture;
}

async function drawPie(ask, prefs, source) {
  const field = statField(prefs.statType);
  const data = await ask("search", { jql: source.jql, fields: field, limit: issueLimit });
  if (!data.issues.length) return [nothing()];
  const groups = topGroups(countBy(data.issues, field))
    .map((group, index) => ({ ...group, color: group.key === null ? otherColor : chartColors[index] }));
  const legend = groups.map(({ label, clause, count, color }) => {
    const swatch = node("i", "swatch");
    swatch.style.background = color;
    const name = clause ? listLink(label, `${source.name}: ${label}`, andJql(source.jql, clause)) : node("span", "", label);
    return node("li", "", swatch, name, node("span", "count", String(count)));
  });
  return [
    donut(groups, groups.reduce((sum, { count }) => sum + count, 0)),
    node("p", "pie-title", fieldTitle(field), node("br"), listLink(`Всего задач: ${data.total}`, source.name, source.jql)),
    node("ul", "legend", ...legend), ...partial(data),
  ];
}

function chartFrame(rows, highest) {
  const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000].find(size => highest / size <= 5) ?? Math.ceil(highest / 5);
  const top = Math.max(step, Math.ceil(highest / step) * step);
  const box = { left: 34, right: 590, top: 10, bottom: 250 };
  const y = value => box.bottom - value / top * (box.bottom - box.top);
  const picture = svg("svg", { viewBox: "0 0 600 280", class: "plot" });
  for (let value = 0; value <= top; value += step) {
    picture.append(svg("line", { x1: box.left, x2: box.right, y1: y(value), y2: y(value), class: value ? "grid" : "axis" }),
      svg("text", { x: box.left - 8, y: y(value) + 4, "text-anchor": "end" }, String(value)));
  }
  const every = Math.ceil(rows.length / 7);
  const label = (row, x, index) => {
    if (index % every) return;
    picture.append(svg("text", { x, y: 270, "text-anchor": "middle" }, row.start.toLocaleDateString("ru-RU", { day: "numeric", month: "short" })));
  };
  return { picture, box, y, label };
}

const periodText = row => row.start.toLocaleDateString("ru-RU");

function legendLine(items) {
  return node("ul", "legend inline", ...items.map(([color, label]) => {
    const swatch = node("i", "swatch");
    swatch.style.background = color;
    return node("li", "", swatch, label);
  }));
}

async function drawTrend(ask, prefs, source) {
  const days = Number(prefs.daysprevious) || 30;
  const period = prefs.periodName || "daily";
  const load = field => ask("search", { jql: andJql(source.jql, `${jqlField(field)} >= -${days}d`), fields: field, limit: issueLimit });
  const [created, resolved] = await Promise.all([load("created"), load("resolutiondate")]);
  const dates = (data, field) => data.issues.map(({ fields }) => fields[field]);
  const rows = buckets([dates(created, "created"), dates(resolved, "resolutiondate")], period, days);
  const cumulative = prefs.isCumulative !== "false" && prefs.operation !== "count";
  if (cumulative) rows.forEach((row, i) => { if (i) row.counts = row.counts.map((count, k) => count + rows[i - 1].counts[k]); });
  const { picture, box, y, label } = chartFrame(rows, Math.max(...rows.flatMap(({ counts }) => counts), 1));
  const x = index => box.left + 12 + index * (box.right - box.left - 24) / Math.max(rows.length - 1, 1);
  const line = k => rows.map(({ counts }, i) => `${x(i).toFixed(1)} ${y(counts[k]).toFixed(1)}`);
  picture.append(svg("path", { d: `M${line(0).join("L")}L${line(1).reverse().join("L")}Z`, class: "between" }));
  [createdColor, resolvedColor].forEach((color, k) => {
    picture.append(svg("path", { d: `M${line(k).join("L")}`, stroke: color, class: "line" }));
    if (rows.length <= 40) rows.forEach(({ counts }, i) => picture.append(svg("circle", { cx: x(i), cy: y(counts[k]), r: 4, fill: color })));
  });
  rows.forEach((row, i) => {
    label(row, x(i), i);
    const width = (box.right - box.left) / rows.length;
    picture.append(svg("rect", { x: x(i) - width / 2, y: box.top, width, height: box.bottom - box.top, class: "hit" },
      hint(`${periodText(row)}\nСоздано: ${row.counts[0]}\nРешено: ${row.counts[1]}`)));
  });
  picture.setAttribute("role", "img");
  picture.setAttribute("aria-label", `Создано ${created.total}, решено ${resolved.total} за ${days} дн.`);
  const legend = legendLine([[createdColor, `Созданные (${created.total})`], [resolvedColor, `Решённые (${resolved.total})`]]);
  return [picture, legend, node("p", "muted", `Последние ${days} дн.${cumulative ? ", с накоплением" : ""}.`), ...partial(created), ...partial(resolved)];
}

async function drawRecent(ask, prefs, source) {
  const days = Number(prefs.daysprevious) || 30;
  const data = await ask("search", { jql: andJql(source.jql, `created >= -${days}d`), fields: "created,resolution", limit: issueLimit });
  const pick = solved => data.issues.filter(({ fields }) => Boolean(fields.resolution) === solved).map(({ fields }) => fields.created);
  const [solved, open] = [pick(true), pick(false)];
  const rows = buckets([solved, open], prefs.periodName || "daily", days);
  const { picture, box, y, label } = chartFrame(rows, Math.max(...rows.map(({ counts }) => counts[0] + counts[1]), 1));
  const slot = (box.right - box.left) / rows.length;
  const width = Math.min(slot * 0.7, 48);
  rows.forEach((row, i) => {
    const middle = box.left + slot * (i + 0.5);
    const [a, b] = row.counts;
    const bar = (from, count, color) => {
      const height = y(from) - y(from + count) - (from ? 2 : 0);
      if (count) picture.append(svg("rect", { x: middle - width / 2, y: y(from + count), width, height: Math.max(height, 1), rx: 2, fill: color }));
    };
    bar(0, a, resolvedColor);
    bar(a, b, createdColor);
    label(row, middle, i);
    picture.append(svg("rect", { x: middle - slot / 2, y: box.top, width: slot, height: box.bottom - box.top, class: "hit" },
      hint(`${periodText(row)}\nРешено: ${a}\nНе решено: ${b}`)));
  });
  picture.setAttribute("role", "img");
  picture.setAttribute("aria-label", `Создано ${data.total} за ${days} дн., из них решено ${solved.length}`);
  return [picture, legendLine([[createdColor, `Не решено (${open.length})`], [resolvedColor, `Решено (${solved.length})`]]),
    node("p", "muted", `Создано за последние ${days} дн.: ${data.total}.`), ...partial(data)];
}

async function drawMatrix(ask, prefs, source) {
  const [across, down] = [statField(prefs.xstattype), statField(prefs.ystattype)];
  const data = await ask("search", { jql: source.jql, fields: `${across},${down}`, limit: issueLimit });
  if (!data.issues.length) return [nothing()];
  const columns = countBy(data.issues, across, { sortBy: "natural", descending: false });
  const all = countBy(data.issues, down, { sortBy: prefs.sortBy, descending: prefs.sortDirection !== "asc" });
  const limit = Number(prefs.numberToShow) || 10;
  const rows = all.slice(0, limit).map(group => {
    const own = data.issues.filter(issue => fieldValues(issue, down).some(value => describeValue(down, value).key === group.key));
    const counts = new Map(countBy(own, across).map(({ key, count }) => [key, count]));
    return [listLink(group.label, `${source.name}: ${group.label}`, andJql(source.jql, group.clause)),
      ...columns.map(({ key }) => String(counts.get(key) ?? 0)), String(own.length)];
  });
  const rest = all.length > limit ? [node("p", "muted", `Показано ${limit} строк из ${all.length}.`)] : [];
  return [table([fieldTitle(down), ...columns.map(({ label }) => label), "Всего"], rows, "matrix-table"), ...rest, ...partial(data)];
}

const drawers = { issues: drawIssues, assigned: drawIssues, stats: drawStats, pie: drawPie, trend: drawTrend, recent: drawRecent, matrix: drawMatrix };
const kindTitles = {
  issues: "Результаты фильтра", stats: "Статистика по задачам", pie: "Круговая диаграмма",
  trend: "Созданные и решённые", recent: "Недавно созданные", matrix: "Статистика по двум полям",
};

async function drawGadget(gadget, title, body, ask) {
  const kind = gadgetKind(gadget);
  if (!kind) {
    title.textContent = gadget.prefs.title || gadget.title || "Гаджет";
    const note = node("p", "muted", gadget.error || "Этот гаджет рисует дополнение Jira. Его данные через API недоступны, откройте его в браузере.");
    note.title = gadget.module || gadget.spec;
    return [note];
  }
  if (kind === "assigned") {
    title.textContent = "Назначенные мне";
    const jql = "assignee = currentUser() AND resolution IS EMPTY ORDER BY priority DESC, created ASC";
    return drawIssues(ask, gadget.prefs, { name: "Назначенные мне", jql });
  }
  title.textContent = kindTitles[kind];
  const source = gadgetSource(gadget.prefs);
  if (!source) throw new Error("В настройках гаджета в Jira не выбран фильтр.");
  source.name = gadget.prefs.name;
  if (source.filter && (!source.name || kind === "issues")) {
    let filter;
    try { filter = await ask("filter", { filter: Number(source.filter) }); }
    catch (error) {
      if (error.stale) throw error;
      throw new Error("Не удалось получить фильтр этого гаджета. Проверьте в Jira, что он существует и открыт для вас.");
    }
    source.name = filter.name;
    source.ordered = filter.jql;
  }
  source.name ||= "Задачи";
  const stat = kind === "stats" ? ` (${fieldTitle(statField(gadget.prefs.statType))})` : "";
  title.textContent = `${kindTitles[kind]}: ${source.name}${stat}`;
  return drawers[kind](ask, gadget.prefs, source);
}

const columnWidths = { A: "1fr", AA: "1fr 1fr", AB: "1fr 2fr", BA: "2fr 1fr", AAA: "1fr 1fr 1fr", ABA: "1fr 2fr 1fr" };

/** Запрос, ответ на который отбрасывается, если current() уже не верно. */
function askWhile(current) {
  return async (action, args) => {
    const { data, error } = await request(action, args);
    if (!current()) throw Object.assign(new Error("stale"), { stale: true });
    if (error) throw new Error(error);
    return data;
  };
}

function gadgetCard(gadget, ask, action) {
  const title = node("h3", "", gadget.title || "Гаджет");
  const body = node("div", "gadget-body", node("p", "muted", "Загрузка…"));
  const card = node("section", "card gadget", node("div", "gadget-head", title, ...(action ? [action] : [])), body);
  const draw = async () => {
    try {
      body.replaceChildren(...await drawGadget(gadget, title, body, ask));
    } catch (error) {
      if (!error.stale) body.replaceChildren(node("p", "error", error.message));
    }
  };
  return { card, draw };
}

const gadgetId = ({ module, spec, prefs }) => JSON.stringify([module, spec, Object.entries(prefs).sort(([a], [b]) => a < b ? -1 : 1)]);
const onHome = gadget => homeGadgets.some(item => gadgetId(item) === gadgetId(gadget));

async function setHome(gadgets) {
  const run = ++homeRun;
  const { error } = await request("set_home", { gadgets });
  if (run !== homeRun) return null;
  if (!error) {
    homeGadgets = gadgets;
    drawHome(run);
  }
  return error;
}

function pinButton(gadget) {
  const pin = button("", async () => {
    pin.disabled = true;
    const error = await setHome(onHome(gadget)
      ? homeGadgets.filter(item => gadgetId(item) !== gadgetId(gadget)) : [...homeGadgets, gadget]);
    pin.disabled = false;
    if (error) status("dashboard-message", error, true);
    show();
  });
  pin.className = "pin";
  const show = () => {
    pin.textContent = onHome(gadget) ? "Убрать с главной" : "На главную";
  };
  show();
  return pin;
}

async function drawHome(run) {
  const ask = askWhile(() => run === homeRun);
  const jobs = [];
  el("home-grid").replaceChildren(...homeGadgets.map(gadget => {
    const remove = button("Убрать", async () => {
      const error = await setHome(homeGadgets.filter(item => item !== gadget));
      if (error) status("notice", error, true);
    });
    remove.className = "pin";
    const { card, draw } = gadgetCard(gadget, ask, remove);
    jobs.push(draw);
    return card;
  }));
  document.body.classList.toggle("with-home", homeGadgets.length > 0);
  status("home-message", homeGadgets.length ? "" : "Здесь может быть статистика с рабочего стола. Откройте «Рабочий стол» и нажмите «На главную» у нужного гаджета.");
  if (!fieldNames && homeGadgets.some(({ prefs }) => /customfield_/.test(JSON.stringify(prefs)))) {
    try { await loadFields(ask); } catch { return; }
  }
  await Promise.all(jobs.map(draw => draw()));
}

async function loadFields(ask) {
  try {
    fieldNames = Object.fromEntries((await ask("fields")).map(({ id, name }) => [id, name]));
  } catch (error) {
    if (error.stale) throw error;
  }
}

/** Ищет на рабочих столах гаджеты, которые показываются на главной с самого начала. */
async function findHomeGadgets(ask) {
  const found = homeDefaults.map(() => null);
  const { dashboards: pages } = await ask("dashboards");
  const near = ({ name }) => /kazakhstan|казахстан/i.test(name) ? 0 : 1;
  for (const { id } of [...pages].sort((a, b) => near(a) - near(b)).slice(0, 20)) {
    let page;
    try { page = await ask("dashboard", { dashboard: Number(id) }); }
    catch (error) { if (error.stale) throw error; continue; }
    for (const gadget of page.gadgets) {
      if (gadgetKind(gadget) !== "stats" || statField(gadget.prefs.statType) !== "assignee") continue;
      let { name } = gadget.prefs;
      const source = gadgetSource(gadget.prefs);
      if (!name && source?.filter) {
        try { name = (await ask("filter", { filter: Number(source.filter) })).name; }
        catch (error) { if (error.stale) throw error; }
      }
      const index = homeDefaults.indexOf((name ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim());
      if (index >= 0) found[index] ??= gadget;
    }
    if (found.every(Boolean)) break;
  }
  return found;
}

async function loadHome() {
  const run = ++homeRun;
  const ask = askWhile(() => run === homeRun);
  try {
    const saved = await ask("home");
    if (saved) homeGadgets = saved;
    else if (currentServer === mainServer) {
      if (!homeGadgets.length) status("home-message", "Загрузка статистики…");
      const found = await findHomeGadgets(ask);
      homeGadgets = found.filter(Boolean);
      // Запоминаем только полный набор, иначе поиск повторится в следующий раз.
      if (found.every(Boolean)) request("set_home", { gadgets: homeGadgets });
    }
    await drawHome(run);
  } catch (error) {
    if (!error.stale) status("home-message", error.message, true);
  }
}

async function openDashboard(id) {
  const run = ++dashboardRun;
  const ask = askWhile(() => run === dashboardRun);
  currentDashboard = id;
  for (const item of el("dashboard-list").children) item.setAttribute("aria-pressed", String(item.dataset.id === String(id)));
  el("dashboard-title").textContent = dashboards.find(item => item.id === id)?.name ?? "Рабочий стол";
  el("dashboard-grid").replaceChildren();
  status("dashboard-message", "Загрузка рабочего стола…");
  try {
    const page = await ask("dashboard", { dashboard: Number(id) });
    status("dashboard-message", page.gadgets.length ? "" : "На этом рабочем столе нет гаджетов.");
    const widths = columnWidths[page.layout] ?? "1fr 1fr";
    const columns = widths.split(" ").map(() => node("div", "dashboard-column"));
    el("dashboard-grid").style.setProperty("--columns", widths);
    el("dashboard-grid").replaceChildren(...columns);
    const jobs = page.gadgets.map(gadget => {
      const { card, draw } = gadgetCard(gadget, ask, gadgetKind(gadget) ? pinButton(gadget) : null);
      columns[Math.min(gadget.column, columns.length - 1)].append(card);
      return draw;
    });
    // По нескольку гаджетов сразу, чтобы не перегружать Jira.
    await Promise.all([0, 1, 2].map(async () => { while (jobs.length && run === dashboardRun) await jobs.shift()(); }));
  } catch (error) {
    if (!error.stale) status("dashboard-message", error.message, true);
  }
}

async function showDashboards() {
  showView("dashboard");
  if (dashboards) return;
  const run = ++dashboardRun;
  const ask = askWhile(() => run === dashboardRun);
  status("dashboard-message", "Загрузка рабочих столов…");
  try {
    const [list] = await Promise.all([ask("dashboards"), loadFields(ask)]);
    dashboards = list.dashboards;
    if (!dashboards.length) {
      dashboards = null;
      status("dashboard-message", "Jira не вернула рабочих столов. Добавьте нужный в избранное в Jira.");
      return;
    }
    el("dashboard-list").replaceChildren(...dashboards.map(({ id, name }) => {
      const item = button(name, () => {
        openDashboard(id);
        request("remember_dashboard", { dashboard: id });
      });
      item.dataset.id = id;
      return item;
    }));
    const last = dashboards.find(({ id }) => id === list.last) ?? dashboards[0];
    await openDashboard(last.id);
  } catch (error) {
    if (!error.stale) status("dashboard-message", error.message, true);
  }
}

function resetDashboards() {
  dashboardRun++;
  homeRun++;
  homeGadgets = [];
  fieldNames = null;
  el("home-grid").replaceChildren();
  status("home-message");
  el("home").hidden = true;
  document.body.classList.remove("with-home");
  dashboards = currentDashboard = null;
  el("dashboard-list").replaceChildren();
  el("dashboard-grid").replaceChildren();
  el("dashboard-title").textContent = "Рабочий стол";
  document.body.classList.remove("on-dashboard");
  el("dashboard").hidden = el("timesheet").hidden = true;
}

el("dashboards").onclick = showDashboards;
el("dashboard-refresh").onclick = () => currentDashboard && dashboards ? openDashboard(currentDashboard) : showDashboards();
