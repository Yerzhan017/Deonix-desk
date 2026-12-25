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
  for (const { issue = {}, started, startDate, timeSpentSeconds = 0, comment } of worklogs) {
    // В документации Tempo поле называется startDate, а сервер присылает started.
    const day = String(started ?? startDate ?? "").slice(0, 10);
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
      required: plan?.requiredSeconds ?? 0, past: id < today,
      title: [shortDate(id), holiday && (plan.holiday?.name || "Праздник")].filter(Boolean).join(", "),
    };
  });
}

/** Подпись и цвет итога за день: меньше нормы в прошедший день или норма выполнена. */
function dayTotal(day, seconds = 0) {
  const short = day.past && seconds < day.required;
  const mark = short ? "short" : day.required && seconds >= day.required ? "full" : "";
  return {
    text: seconds || short ? hours(seconds) : "", mark,
    title: day.required ? `${day.title}: ${hours(seconds)} из ${hours(day.required)} ч` : day.title,
  };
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
      const open = button(entry ? hours(entry.seconds) : "+", () => logTime({ key: row.key, summary: row.summary, date: day.id }));
      open.title = [`${row.key}, ${day.title}`, ...entry?.comments ?? ["Нажмите, чтобы списать время"]].join("\n");
      open.setAttribute("aria-label", `${row.key}, ${day.title}: ${entry ? `${hours(entry.seconds)} ч` : "списать время"}`);
      open.className = entry ? "filled" : "empty";
      if (!entry) open.tabIndex = -1;
      return node("td", day.className, open);
    }));
  });
  const foot = node("tr", "", node("th", "sheet-issue", "Всего"), node("td", "sheet-sum", hours(total)),
    ...days.map(day => {
      const { text, mark, title } = dayTotal(day, totals[day.id]);
      return cell("td", { className: day.className, title }, node("span", mark, text));
    }));
  const columns = node("colgroup", "", node("col", "col-issue"), node("col", "col-sum"), ...days.map(() => node("col")));
  el("sheet-table").replaceChildren(columns, node("thead", "", head), node("tbody", "", ...body), node("tfoot", "", foot));
  el("sheet-scroll").hidden = false;
  status("sheet-message", rows.length ? "" : "В этом месяце время ещё не записано.");
}

let shownSheet = "";

async function loadSheet() {
  const run = ++sheetRun;
  const now = new Date();
  el("sheet-now").hidden = sheetMonth.getFullYear() === now.getFullYear() && sheetMonth.getMonth() === now.getMonth();
  const last = new Date(sheetMonth.getFullYear(), sheetMonth.getMonth() + 1, 0);
  el("sheet-title").textContent = `${monthNames[sheetMonth.getMonth()]} ${sheetMonth.getFullYear()}`;
  const busy = el("timesheet").classList;
  busy.add("loading");
  if (el("sheet-scroll").hidden) status("sheet-message", "Загрузка табеля…", false, true);
  const { data, error } = await request("timesheet", { from: isoDate(sheetMonth), to: isoDate(last) });
  if (run !== sheetRun) return;
  busy.remove("loading");
  if (error) {
    shownSheet = "";
    el("sheet-scroll").hidden = true;
    el("sheet-total").textContent = "";
    el("sheet-progress").style.width = "0";
    status("sheet-message", error, true);
    return;
  }
  if (!el("period-list").children.length) loadPeriods();
  // Те же данные не рисуем заново, чтобы таблица не моргала.
  const sheet = JSON.stringify([isoDate(sheetMonth), isoDate(now), data]);
  if (sheet === shownSheet) return;
  shownSheet = sheet;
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
  shownSheet = "";
  hidePeriods();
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

const periodStatuses = {
  open: ["Открыт", ""], ready_to_submit: ["Готово к отправке", "ready"],
  waiting_for_approval: ["Ожидает утверждения", "waiting"], approved: ["Утверждено", "approved"],
};
const approvalActions = {
  submit: "Отправлено", approve: "Утверждено", reject: "Отклонено", reopen: "Открыто заново", migrated: "Перенесено",
};
let periodCount = 3;
let periodRun = 0;
let shownPeriods = "";

/** Tempo отдаёт даты строкой или частями, понимаем оба вида. */
function tempoDate(value) {
  if (typeof value === "string") return /^\d{4}-\d{2}-\d{2}/.exec(value)?.[0] ?? null;
  if (!value?.year) return null;
  return `${value.year}-${pad(value.monthOfYear)}-${pad(value.dayOfMonth)}`;
}

/** Первый список внутри ответа: Tempo заворачивает их по-разному. */
function listOf(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  return Object.values(value).find(Array.isArray) ?? [];
}

function readPeriods(data) {
  const today = isoDate(new Date());
  return listOf(data).map(item => ({
    from: tempoDate(item.period?.dateFrom), to: tempoDate(item.period?.dateTo),
    status: String(item.status ?? "").toLowerCase(),
    worked: item.workedSeconds ?? 0, required: item.requiredSeconds ?? 0,
    reviewer: item.action?.reviewer ?? null,
  })).filter(item => item.from && item.to)
    .sort((a, b) => a.from < b.from ? 1 : -1)
    .map(item => ({ ...item, current: item.from <= today && today <= item.to }));
}

const canSubmit = ({ status }) => status === "open" || status === "ready_to_submit";

function periodCard(period, index, periods) {
  const previous = index > 0 && periods[index - 1].current;
  const name = period.current ? "Текущий период" : previous ? "Предыдущий период" : `Период ${shortDate(period.from)}`;
  const [label, mark] = periodStatuses[period.status] ?? [period.status, ""];
  const head = node("div", "period-head", node("strong", "", name), node("span", `badge ${mark}`, label));
  if (canSubmit(period)) {
    const send = button("Отправить", () => submitPeriod(period, periods));
    if (period.current) send.className = "primary";
    head.append(send);
  } else {
    const extra = period.worked - period.required;
    if (extra) head.append(node("span", extra > 0 ? "ahead" : "behind", extra > 0 ? `+${hours(extra)} ч сверх нормы` : `Не хватает ${hours(-extra)} ч`));
  }
  const bar = node("i", "period-bar", node("b"));
  bar.firstChild.style.width = `${period.required ? Math.min(period.worked / period.required, 1) * 100 : 100}%`;
  return node("section", "period", head, bar, node("div", "period-foot",
    node("span", "", `${shortDate(period.from)} – ${shortDate(period.to)}`), node("span", "", `${hours(period.worked)} / ${hours(period.required)} ч`)));
}

async function loadPeriods() {
  const run = ++periodRun;
  const list = el("period-list");
  if (!list.children.length) status("period-message", "Загрузка периодов…", false, true);
  el("period-more").disabled = true;
  const { data, error } = await request("periods", { date: isoDate(new Date()), count: periodCount });
  if (run !== periodRun) return;
  el("period-more").disabled = false;
  const periods = readPeriods(data);
  // Названия полей помогут понять, что изменилось в ответе Tempo. Самих данных в сообщении нет.
  const [first] = listOf(data);
  const reason = first ? `Не удалось разобрать периоды Tempo. Поля ответа: ${Object.keys(first).join(", ")}; ${Object.keys(first.period ?? {}).join(", ")}.` : "Tempo не вернул периоды табеля.";
  status("period-message", error ?? (periods.length ? "" : reason), Boolean(error));
  const loaded = JSON.stringify(periods);
  if (error || loaded === shownPeriods) return;
  shownPeriods = loaded;
  const before = list.children.length;
  list.replaceChildren(...periods.map(periodCard));
  // Плавно появляются только новые строки, остальные остаются на месте.
  [...list.children].slice(before).forEach(card => card.classList.add("fresh"));
}

/** Кнопка «Отправить текущий период»: сразу открывает окно отправки. */
async function submitCurrent() {
  const send = el("period-send");
  const generation = session;
  send.disabled = true;
  const { data, error } = await request("periods", { date: isoDate(new Date()), count: periodCount });
  send.disabled = false;
  if (session !== generation || el("timesheet").hidden) return;
  const periods = readPeriods(data);
  const current = periods.find(period => period.current);
  if (error) toast(error);
  else if (!current) toast("Tempo не вернул текущий период. Откройте список периодов стрелкой рядом.");
  else if (canSubmit(current)) submitPeriod(current, periods);
  else toast(`Отправить нельзя, статус текущего периода: ${periodStatuses[current.status]?.[0] ?? current.status}`);
}

function hidePeriods() {
  periodRun++;
  periodCount = 3;
  shownPeriods = "";
  el("periods").hidePopover?.();
  el("period-list").replaceChildren();
}

function submitPeriod(period, periods) {
  el("periods").hidePopover();
  operation("Отправить табель на утверждение", async (run, active, fail) => {
    operationBody.append(node("p", "", `Период ${shortDate(period.from)} – ${shortDate(period.to)}, записано ${hours(period.worked)} из ${hours(period.required)} ч.`));
    if (period.worked < period.required) operationBody.append(node("p", "warning", `До нормы не хватает ${hours(period.required - period.worked)} ч.`));
    const { form, submit } = formWithSave(operationBody, "Отправить на утверждение", async () => {
      if (!reviewer.value) throw new Error("Выберите, кто утвердит табель.");
      await run("submit_period", { date: period.from, reviewer: reviewer.value, comment: comment.value.trim() });
      if (!active()) return;
      dialog.close();
      toast(`Табель ${shortDate(period.from)} – ${shortDate(period.to)} отправлен на утверждение`);
      loadPeriods();
    }, fail);
    submit.disabled = true;
    const reviewer = control(form, "Кто утверждает *", document.createElement("select"));
    reviewer.required = true;
    const people = new Map();
    const offer = (users, chosen) => {
      for (const user of users) if (user?.key) people.set(user.key, user.displayName ?? user.name ?? user.key);
      const value = chosen ?? reviewer.value;
      reviewer.replaceChildren(...[["", "Выберите…"], ...people].map(([key, name]) => {
        const option = document.createElement("option");
        option.value = key;
        option.textContent = name;
        return option;
      }));
      reviewer.value = people.has(value) ? value : "";
    };
    const search = document.createElement("input");
    search.placeholder = "Имя или логин";
    control(form, "Найти другого человека", search);
    const find = async () => {
      if (!search.value.trim()) return;
      try {
        const users = await run("find_users", { name: search.value.trim() });
        if (!active()) return;
        if (!users?.length) throw new Error("Никого не найдено.");
        status("operation-error");
        offer(users, users[0].key);
      } catch (error) { fail(error); }
    };
    // Enter в поле поиска ищет человека, а не отправляет табель.
    search.onkeydown = event => { if (event.key === "Enter") { event.preventDefault(); find(); } };
    form.append(button("Найти", find));
    const comment = control(form, "Комментарий", document.createElement("textarea"));
    comment.rows = 2;
    form.append(submit);
    offer([]);
    const last = periods.map(item => item.reviewer).find(user => user?.key);
    let suggested = [];
    try { suggested = listOf(await run("reviewers")).map(item => item?.user ?? item?.reviewer ?? item); }
    catch { /* Без подсказок остаются прошлый утверждающий и поиск. */ }
    if (!active()) return;
    const found = last ? [last, ...suggested] : suggested;
    if (!reviewer.value) offer(found, last?.key ?? (suggested.length === 1 ? suggested[0]?.key : ""));
    submit.disabled = false;
  });
}

function approvalLog() {
  el("periods").hidePopover();
  operation("Журнал утверждения", async (run, active) => {
    const to = new Date();
    const from = new Date(to.getFullYear(), to.getMonth() - 3, to.getDate());
    const message = node("p", "muted", "Загрузка…");
    operationBody.append(message);
    let data;
    try { data = await run("approval_log", { from: isoDate(from), to: isoDate(to) }); }
    catch (error) { message.remove(); throw error; }
    if (!active()) return;
    const items = data?.period ? [data] : listOf(data);
    const rows = items.map(({ action, period }) => {
      const dates = [tempoDate(period?.dateFrom), tempoDate(period?.dateTo)].filter(Boolean).map(shortDate).join(" – ");
      const who = action?.actor?.displayName ?? action?.actor?.name;
      const created = typeof action?.created === "string" ? formatDate(action.created) : null;
      return node("section", "period", node("div", "period-head", node("strong", "", dates), node("span", "badge", approvalActions[action?.name] ?? action?.name ?? "—")),
        node("div", "period-foot", node("span", "", [who, created].filter(Boolean).join(" · ")), node("span", "", action?.comment ?? "")));
    });
    message.textContent = "За последние три месяца записей нет.";
    if (rows.length) message.replaceWith(...rows);
  });
}

dropdown(el("periods-open"), el("periods"), loadPeriods);
el("period-send").onclick = submitCurrent;
el("period-more").onclick = () => {
  periodCount += 4;
  loadPeriods();
};
el("period-log").onclick = approvalLog;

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

/** Подсказки под полем ввода. Возвращает список, который можно дополнять. */
function suggest(input, picked) {
  const items = [];
  const panel = node("div", "suggest");
  panel.popover = "manual";
  panel.id = "suggestions";
  panel.setAttribute("role", "listbox");
  input.after(panel);
  input.autocomplete = "off";
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-controls", panel.id);
  input.setAttribute("aria-expanded", "false");
  let active = -1;
  const close = () => {
    panel.hidePopover();
    active = -1;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  };
  const choose = text => {
    input.value = text;
    close();
    picked();
  };
  const mark = index => {
    active = index;
    [...panel.children].forEach((row, place) => row.setAttribute("aria-selected", String(place === index)));
    panel.children[index].scrollIntoView({ block: "nearest" });
    input.setAttribute("aria-activedescendant", panel.children[index].id);
  };
  const open = all => {
    const term = all ? "" : input.value.trim().toLowerCase();
    const found = items.filter(text => text.toLowerCase().includes(term)).slice(0, 30);
    if (!found.length) return close();
    active = -1;
    panel.replaceChildren(...found.map((text, index) => {
      const row = node("div", "", text);
      row.id = `suggestion-${index}`;
      row.setAttribute("role", "option");
      // Иначе поле потеряет фокус раньше, чем сработает щелчок.
      row.onmousedown = event => event.preventDefault();
      row.onclick = event => {
        event.preventDefault();
        choose(text);
      };
      return row;
    }));
    const place = input.getBoundingClientRect();
    Object.assign(panel.style, { top: `${place.bottom + 6}px`, left: `${place.left}px`, width: `${place.width}px` });
    panel.showPopover();
    input.setAttribute("aria-expanded", "true");
  };
  input.addEventListener("input", () => open(false));
  input.addEventListener("click", () => open(true));
  input.addEventListener("blur", close);
  input.addEventListener("keydown", event => {
    const shown = panel.matches(":popover-open");
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!shown) open(true);
      const count = panel.children.length;
      if (count) mark((active + (event.key === "ArrowDown" ? 1 : active < 0 ? 0 : -1) + count) % count);
    } else if (shown && event.key === "Enter" && active >= 0) {
      event.preventDefault();
      choose(panel.children[active].textContent);
    } else if (shown && event.key === "Escape") {
      event.preventDefault();
      close();
    }
  });
  return items;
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
    form.append(row, hint, needed, more, submit);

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
    const known = suggest(issue, loadOptions);
    run("list", { start: 0, jql: defaultJql }).then(page => {
      known.push(...(page?.issues ?? []).map(({ key, fields }) => `${key} · ${fields.summary}`));
    }).catch(() => {});
  });
}
