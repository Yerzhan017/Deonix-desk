"use strict";

// Табель и списание времени. Данные берутся из Tempo.

const monthNames = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
const dayNames = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];

let sheetMonth = null;
let sheetRun = 0;

const pad = number => String(number).padStart(2, "0");
const isoDate = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const localDate = text => new Date(`${text}T00:00`);
const shortDate = text => text.split("-").reverse().join(".");
const hours = seconds => (Math.round(seconds / 36) / 100).toLocaleString("ru-RU");

function duration(seconds) {
  const minutes = Math.round(seconds / 60);
  return [[Math.floor(minutes / 60), "ч"], [minutes % 60, "м"]].filter(([count]) => count).map(part => part.join("")).join(" ") || "0ч";
}

/** Понимает «1ч 30м», «1h 30m», «1:30», «1,5» и просто число часов. Возвращает секунды или null. */
function parseTime(text) {
  const value = text.trim().toLowerCase().replaceAll(",", ".");
  const clock = /^(\d+):([0-5]\d)$/.exec(value);
  if (clock) return clock[1] * 3600 + clock[2] * 60;
  if (/^\d+(\.\d+)?$/.test(value)) return Math.round(value * 60) * 60;
  const part = /(\d+(?:\.\d+)?)\s*(?:(ч|h)|(м|m))[a-zа-я]*\.?\s*/y;
  let seconds = 0;
  while (part.lastIndex < value.length) {
    const found = part.exec(value);
    if (!found) return null;
    seconds += found[1] * (found[2] ? 3600 : 60);
  }
  return value ? Math.round(seconds / 60) * 60 : null;
}

/** Складывает записи Tempo в строки по задачам и считает итоги по дням. */
function sheetRows(worklogs) {
  const rows = new Map();
  const totals = {};
  let total = 0;
  for (const { issue = {}, startDate = "", timeSpentSeconds = 0, comment } of worklogs) {
    const day = startDate.slice(0, 10);
    const row = rows.get(issue.key) ?? { key: issue.key ?? "—", summary: issue.summary ?? "", type: issue.issueType, total: 0, days: {} };
    const cell = row.days[day] ??= { seconds: 0, comments: [] };
    cell.seconds += timeSpentSeconds;
    if (comment) cell.comments.push(comment);
    row.total += timeSpentSeconds;
    totals[day] = (totals[day] ?? 0) + timeSpentSeconds;
    total += timeSpentSeconds;
    rows.set(issue.key, row);
  }
  const order = [...rows.values()].sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true }));
  return { rows: order, totals, total };
}

/** Дни месяца. Выходные и праздники берутся из графика Tempo, без него выходные считаются по календарю. */
function sheetDays(month, schedule) {
  const planned = new Map((schedule?.days ?? []).map(day => [day.date, day]));
  const today = isoDate(new Date());
  const count = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(month.getFullYear(), month.getMonth(), index + 1);
    const id = isoDate(date);
    const plan = planned.get(id);
    const holiday = /^HOLIDAY/.test(plan?.type ?? "");
    const off = plan ? plan.type !== "WORKING_DAY" : [0, 6].includes(date.getDay());
    return {
      id, number: index + 1, weekday: dayNames[date.getDay()],
      className: [holiday ? "holiday" : off ? "off" : "", id === today ? "today" : ""].filter(Boolean).join(" "),
      title: [shortDate(id), holiday && (plan.holiday?.name || "Праздник")].filter(Boolean).join(", "),
    };
  });
}

function drawSheet({ worklogs, schedule }) {
  const { rows, totals, total } = sheetRows(Array.isArray(worklogs) ? worklogs : []);
  const days = sheetDays(sheetMonth, schedule);
  const required = schedule?.requiredSeconds;
  el("sheet-total").textContent = `Всего часов ${hours(total)}${required ? ` из ${hours(required)}` : ""}`;
  el("sheet-progress").style.width = `${required ? Math.min(total / required, 1) * 100 : 0}%`;
  const cell = (tag, { className, title }, ...children) => {
    const item = node(tag, className, ...children);
    if (title) item.title = title;
    return item;
  };
  const head = node("tr", "", node("th", "sheet-issue", "Задача"), node("th", "sheet-sum", "В системе"),
    ...days.map(day => cell("th", day, node("small", "", day.weekday), String(day.number))));
  const body = rows.map(row => {
    const name = node("div", "sheet-name", typeMark(row.type || "Задача"), node("div", "", node("span", "", row.summary), issueLink(row.key, row.key)));
    name.title = row.summary;
    return node("tr", "", node("th", "sheet-issue", name), node("td", "sheet-sum", hours(row.total)), ...days.map(day => {
      const entry = row.days[day.id];
      const open = button(entry ? hours(entry.seconds) : "", () => logTime({ key: row.key, summary: row.summary, date: day.id }));
      open.title = [`${row.key}, ${day.title}`, ...entry?.comments ?? ["Нажмите, чтобы списать время"]].join("\n");
      open.setAttribute("aria-label", `${row.key}, ${day.title}: ${entry ? `${hours(entry.seconds)} ч` : "списать время"}`);
      if (!entry) open.tabIndex = -1;
      return node("td", day.className, open);
    }));
  });
  const foot = node("tr", "", node("th", "sheet-issue", "Всего"), node("td", "sheet-sum", hours(total)),
    ...days.map(day => node("td", day.className, totals[day.id] ? hours(totals[day.id]) : "")));
  el("sheet-table").replaceChildren(node("thead", "", head), node("tbody", "", ...body), node("tfoot", "", foot));
  el("sheet-scroll").hidden = false;
  status("sheet-message", rows.length ? "" : "В этом месяце время ещё не записано.");
}

async function loadSheet() {
  const run = ++sheetRun;
  const last = new Date(sheetMonth.getFullYear(), sheetMonth.getMonth() + 1, 0);
  el("sheet-title").textContent = `${monthNames[sheetMonth.getMonth()]} ${sheetMonth.getFullYear()}`;
  const busy = el("timesheet").classList;
  busy.add("loading");
  if (el("sheet-scroll").hidden) status("sheet-message", "Загрузка табеля…", false, true);
  const { data, error } = await request("timesheet", { from: isoDate(sheetMonth), to: isoDate(last) });
  if (run !== sheetRun) return;
  busy.remove("loading");
  if (error) {
    el("sheet-scroll").hidden = true;
    el("sheet-total").textContent = "";
    el("sheet-progress").style.width = "0";
    status("sheet-message", error, true);
    return;
  }
  drawSheet(data);
  const scroll = el("sheet-scroll");
  const today = scroll.querySelector("th.today");
  // Сегодняшний день должен быть виден и в узком окне.
  scroll.scrollLeft = today && today.offsetLeft + today.offsetWidth > scroll.clientWidth ? today.offsetLeft - scroll.clientWidth + 120 : 0;
}

function showMonth(shift) {
  const from = shift && sheetMonth ? sheetMonth : new Date();
  sheetMonth = new Date(from.getFullYear(), from.getMonth() + shift, 1);
  loadSheet();
}

function resetSheet() {
  sheetRun++;
  sheetMonth = null;
  el("sheet-table").replaceChildren();
  el("sheet-scroll").hidden = true;
  el("sheet-total").textContent = "";
  el("timesheet").classList.remove("loading");
  status("sheet-message");
}

el("timesheet-open").onclick = () => {
  showView("timesheet");
  if (sheetMonth) loadSheet();
  else showMonth(0);
};
el("sheet-prev").onclick = () => showMonth(-1);
el("sheet-next").onclick = () => showMonth(1);
el("sheet-now").onclick = () => showMonth(0);
el("sheet-refresh").onclick = loadSheet;
el("sheet-log").onclick = () => logTime({});

const issueKey = text => /^\s*([a-z][a-z0-9_]*-\d+)(?![\w-])/i.exec(text)?.[1].toUpperCase() ?? null;

/** Поле ввода для дополнительного атрибута Tempo. Возвращает функцию, которая читает значение. */
function attributeControl(parent, { name, type, required, staticListValues }, accounts) {
  const kind = type?.value;
  if (kind === "CHECKBOX") {
    const box = checkRow(parent, name);
    return () => box.checked ? "true" : "";
  }
  const choices = kind === "ACCOUNT" ? accounts.filter(({ status = "OPEN" }) => status === "OPEN").map(item => [item.key, item.name])
    : kind === "STATIC_LIST" ? (staticListValues ?? []).filter(item => !item.removed).map(item => [item.value, item.name]) : null;
  const input = document.createElement(choices ? "select" : "input");
  for (const [value, label] of choices ? [["", "Не выбрано"], ...choices] : []) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    input.append(option);
  }
  input.required = Boolean(required);
  control(parent, `${kind === "ACCOUNT" ? "Счёт (account)" : name}${required ? " *" : ""}`, input);
  return () => input.value.trim();
}

function checkRow(parent, label) {
  const box = document.createElement("input");
  box.type = "checkbox";
  parent.append(node("label", "check", box, label));
  return box;
}

function logTime({ key = "", summary = "", date = isoDate(new Date()) }) {
  operation("Списать время", (run, active, fail) => {
    let options = null;
    let loading = null;
    let loaded = "";
    let readers = [];
    let remainingTouched = false;
    const input = (parent, label, type = "text") => {
      const item = document.createElement(type === "textarea" ? type : "input");
      if (type !== "textarea") item.type = type;
      return control(parent, label, item);
    };

    const { form, submit } = formWithSave(operationBody, "Списать время", async () => {
      const seconds = readTime();
      const target = issueKey(issue.value);
      if (!target) throw new Error("Укажите задачу, например PB-123.");
      if (!seconds) throw new Error("Укажите отработанное время, например 1ч 30м.");
      if (seconds > 24 * 3600) throw new Error("В один день помещается не больше 24 часов. Минуты запишите так: 90м.");
      if (period.checked && end.value < day.value) throw new Error("Дата окончания раньше даты начала.");
      // Обязательные поля могли ещё не загрузиться.
      loadOptions();
      const before = options;
      await loading;
      if (!active()) return;
      if (before !== options && !form.reportValidity()) return;
      const left = remaining.value.trim() ? parseTime(remaining.value) : undefined;
      if (left === null) throw new Error("Проверьте оставшееся время, например 2ч.");
      const attributes = {};
      for (const [id, read] of readers) {
        const value = read();
        if (value) attributes[id] = { value };
      }
      const entries = await run("log_time", {
        key: target, date: day.value, end_date: period.checked && end.value !== day.value ? end.value : null,
        started: toJiraDateTime(`${day.value}T09:00`), seconds, comment: comment.value.trim(), remaining: left, attributes,
      });
      if (!active()) return;
      const total = Array.isArray(entries) && entries.length ? entries.reduce((sum, entry) => sum + (entry.timeSpentSeconds ?? 0), 0) : 0;
      toast(`Записано ${duration(total || seconds)} на ${target}`);
      if (!el("timesheet").hidden) loadSheet();
      if (!another.checked) {
        dialog.close();
        return;
      }
      comment.value = time.value = remaining.value = "";
      remainingTouched = false;
      loaded = "";
      loadOptions();
      showTime();
      comment.focus();
    }, fail);

    const issue = input(form, "Задача *");
    issue.required = true;
    issue.placeholder = "Ключ задачи, например PB-123";
    issue.value = key && [key, summary].filter(Boolean).join(" · ");
    const known = document.createElement("datalist");
    known.id = "known-issues";
    issue.setAttribute("list", known.id);
    const comment = input(form, "Описание *", "textarea");
    comment.required = true;
    comment.rows = 3;
    const row = node("div", "form-row");
    const day = input(row, "Дата *", "date");
    day.required = true;
    day.value = date;
    const time = input(row, "Отработано *");
    time.required = true;
    time.placeholder = "Например, 1ч 30м";
    const hint = node("p", "hint");
    const needed = node("div");
    const more = document.createElement("details");
    const extra = node("div", "extra");
    more.append(node("summary", "", "Дополнительные поля"), extra);
    const period = checkRow(extra, "Период");
    const range = node("div", "fold");
    const rangeBody = node("div");
    range.append(rangeBody);
    const end = input(rangeBody, "Дата окончания", "date");
    end.value = date;
    rangeBody.append(node("p", "hint", "Отработанное время запишется на каждый рабочий день периода."));
    rangeBody.inert = true;
    extra.append(range);
    const remaining = input(extra, "Оставшееся время");
    remaining.placeholder = "Например, 4ч";
    const optional = node("div");
    extra.append(optional);
    const another = checkRow(extra, "Ещё запись: не закрывать окно после сохранения");
    form.append(known, row, hint, needed, more, submit);

    const readTime = () => parseTime(time.value);

    function showTime() {
      const seconds = readTime();
      hint.textContent = !time.value.trim() ? "Можно писать 1ч 30м, 1:30 или 1,5."
        : seconds ? `Будет записано ${duration(seconds)}${period.checked ? " за каждый рабочий день" : ""}.` : "Не удалось понять время. Пример: 1ч 30м.";
      if (remainingTouched) return;
      const left = options?.remaining;
      remaining.value = left == null || period.checked ? "" : duration(Math.max(0, left - (seconds ?? 0)));
    }

    function loadOptions() {
      const target = issueKey(issue.value);
      if (!target || target === loaded) return;
      loaded = target;
      options = null;
      loading = run("time_options", { key: target }).then(data => {
        if (!data || loaded !== target) return;
        options = data;
        issue.value = [data.key ?? target, data.summary].filter(Boolean).join(" · ");
        needed.replaceChildren();
        optional.replaceChildren();
        readers = data.attributes.filter(({ type }) => type?.value !== "BILLABLE_SECONDS")
          .map(item => [item.key, attributeControl(item.required ? needed : optional, item, data.accounts)]);
        status("operation-error");
        showTime();
      }).catch(error => {
        if (loaded === target) loaded = "";
        throw error;
      });
      // Ошибку покажет и сама форма, если нажать «Списать время».
      loading.catch(fail);
    }

    issue.onchange = loadOptions;
    time.oninput = showTime;
    remaining.oninput = () => { remainingTouched = true; };
    day.onchange = () => { if (!period.checked) end.value = day.value; };
    period.onchange = () => {
      range.classList.toggle("open", period.checked);
      rangeBody.inert = !period.checked;
      showTime();
    };
    showTime();
    loadOptions();
    (key ? comment : issue).focus();
    run("list", { start: 0, jql: defaultJql }).then(page => {
      known.replaceChildren(...(page?.issues ?? []).map(({ key, fields }) => {
        const option = document.createElement("option");
        option.value = `${key} · ${fields.summary}`;
        return option;
      }));
    }).catch(() => {});
  });
}
