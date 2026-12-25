"use strict";

const el = id => document.getElementById(id);
const pending = new Map();
let sequence = 0;
let session = 0;
let issueRequest = 0;
let currentPage = null;
let shownKeys = "";
let selected = null;
let listMode = {};
let listRequest = 0;
const defaultFilters = () => ({ assignee: "mine", statuses: [], projects: [], priority: "" });
let filterSettings = defaultFilters();
let statusOptions = null;
let sortMode = "";
let servers = [];
const commentDrafts = new Map();
const mainServer = "https://jira.data-integration.ru/";
let currentServer = mainServer;
// 3 — номер категории «Выполнено». Он одинаков во всех Jira и не зависит от языка и названий статусов.
const unfinished = "statusCategory != 3";
const defaultJql = `assignee = currentUser() AND ${unfinished} ORDER BY updated DESC, key DESC`;
const sortOptions = [
  ["key", "Ключ задачи — от большего к меньшему", "key DESC"],
  ["project", "По проекту", "project ASC, key DESC"],
  ["created", "По дате создания — новые сначала", "created DESC, key DESC"],
  ["updated", "По дате обновления — новые сначала", "updated DESC, key DESC"],
];
const projectOptions = [
  ["DCS", "Dataflot Customer Service"], ["ICSKZ", "Informatica Customer Service"],
  ["PB", "PASHA Bank Support"], ["PS", "Professional Services"], ["SUP", "Support Internal"],
  ["AH", "Admin Help"], ["BS", "Business Support"], ["CE", "Corporate Event"],
  ["ICS", "Customer Service"], ["DP", "Dataflot PreSale"], ["IA", "Internal Administrative"],
  ["ID", "Internal Development"], ["MCS", "Mayak Customer Service"], ["FMT", "Plus7 FormIT"],
  ["SCAN", "Plus7 Metadata Scanners Management"], ["PD", "Product Development"],
  ["SCS", "Selena Customer Service"],
];

const commentTemplates = [
  ["DeoniX: взято в работу", `Добрый день!

Благодарим за обращение.

Ваша заявка была взята в работу специалистом технической поддержки DeoniX. При обновлении статуса или при необходимости дополнения информации, сообщим в ближайшее время.

С Уважением,

Отдел технической поддержки DeoniX`],
  ["DeoniX: завершено", `Добрый день,

Благодарим за обращение!

Статус Вашей заявки был изменен на Done и задача успешно завершена.

Просьба пройти короткий опрос, который будет направлен вскоре по итогу закрытия. Это поможет нам провести качественную оценку работы специалиста технической поддержки и учесть Ваши пожелания в дальнейшем.

С Уважением,

Отдел технической поддержки DeoniX`],
  ["Kazdigital: взято в работу", `Добрый день!

Благодарим за обращение.

Ваша заявка была взята в работу специалистом технической поддержки Kazdigital. При обновлении статуса или при необходимости дополнения информации, сообщим в ближайшее время.

С Уважением,

Отдел технической поддержки Kazdigital`],
  ["Kazdigital: завершено", `Добрый день,

Благодарим за обращение!

Статус Вашей заявки был изменен на Done и задача успешно завершена.

Просьба оценить работу технической поддержки в шкале до 5 баллов и оставить комментарий. Это поможет нам провести качественную оценку работы специалиста технической поддержки и учесть Ваши пожелания в дальнейшем.

С Уважением,

Отдел технической поддержки Kazdigital`],
  ["DeoniX, английский: взято в работу", `Good afternoon,

Thank you for reaching out.

Your request has been assigned to a DeoniX technical support specialist. We will inform you promptly of any status updates or if additional information is required.

Sincerely,

DeoniX Technical Support Department`],
  ["DeoniX, английский: завершено", `Good afternoon,

Thank you for your request!

Your request status has been updated to Done, and the task has been successfully completed.

Please complete a short survey, which will be sent shortly after the issue is closed. This will help us thoroughly evaluate the technical support specialist's performance and take your feedback into account in the future.

Sincerely,

DeoniX Technical Support Department`],
];

window.receiveJira = reply => {
  const callback = pending.get(reply.id);
  if (callback) {
    pending.delete(reply.id);
    callback(reply);
  }
};

function request(action, parameters = {}) {
  return new Promise(resolve => {
    const id = ++sequence;
    pending.set(id, resolve);
    try {
      const payload = { id, action, ...parameters };
      if (window.__TAURI__) {
        window.__TAURI__.core.invoke("jira_request", { request: payload })
          .then(window.receiveJira, () => window.receiveJira({ id, error: "Не удалось выполнить запрос." }));
      } else {
        window.ipc.postMessage(JSON.stringify(payload));
      }
    } catch {
      pending.delete(id);
      resolve({ error: "Не удалось отправить запрос из приложения." });
    }
  });
}

function status(id, message = "", error = false, busy = false) {
  const node = el(id);
  node.textContent = message;
  node.hidden = !message;
  node.classList.toggle("error", error);
  node.classList.toggle("busy", busy);
}

const serverLabel = url => url.replace(/^https:\/\//, "").replace(/\/$/, "");

function showServers(data) {
  servers = data?.servers ?? [];
  const options = servers.map(({ url }) => [url, serverLabel(url)]);
  el("server").replaceChildren(...[...options, ["", "Другой адрес…"]].map(([value, label]) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    return option;
  }));
  el("server").value = servers[0]?.url ?? "";
  el("remember-row").hidden = el("remember-hint").hidden = !data?.canRemember;
  chooseServer();
}

function chooseServer() {
  const known = servers.find(({ url }) => url === el("server").value);
  el("new-server").hidden = Boolean(known);
  el("forget-server").hidden = !known;
  el("remember").checked = Boolean(known?.tokenSaved);
  el("token").value = "";
  el("token").placeholder = known?.tokenSaved ? "Токен сохранён, вводить не нужно" : "";
}

async function loadServers() {
  const { data, error } = await request("servers");
  showServers(data);
  if (error) status("login-error", error, true);
}

el("server").onchange = () => {
  chooseServer();
  status("login-error");
  el(el("server").value ? "token" : "new-server").focus();
};

el("open-token-page").onclick = async () => {
  const server = el("server").value || el("new-server").value.trim();
  if (!server) {
    status("login-error", "Сначала введите адрес Jira.", true);
    el("new-server").focus();
    return;
  }
  const { error } = await request("open_token_page", { server });
  status("login-error", error, true);
};

el("forget-server").onclick = () => {
  const url = el("server").value;
  operation("Забыть адрес?", (run, active, fail) => {
    const text = document.createElement("p");
    text.textContent = `${serverLabel(url)} исчезнет из списка вместе с сохранённым токеном.`;
    operationBody.append(text, button("Забыть", async () => {
      try {
        const data = await run("forget_server", { server: url });
        if (!active()) return;
        dialog.close();
        showServers(data);
      } catch (error) { fail(error); }
    }));
  });
};

el("connect").onsubmit = async event => {
  event.preventDefault();
  const button = el("connect-button");
  const input = el("token");
  if (button.disabled) return;
  const known = servers.find(({ url }) => url === el("server").value);
  const server = known?.url ?? el("new-server").value.trim();
  if (!server) {
    status("login-error", "Введите адрес Jira.", true);
    el("new-server").focus();
    return;
  }
  if (!input.value.trim() && !known?.tokenSaved) {
    status("login-error", "Введите токен.", true);
    input.focus();
    return;
  }
  const locked = [button, input, el("server"), el("new-server"), el("forget-server"), el("remember")];
  for (const node of locked) node.disabled = true;
  button.textContent = "Подключение…";
  status("login-error");
  const response = request("connect", { server, token: input.value, remember: el("remember").checked });
  input.value = "";
  const { data, error } = await response;
  for (const node of locked) node.disabled = false;
  button.textContent = "Подключиться";
  if (error) {
    status("login-error", error, true);
    input.focus();
    return;
  }
  currentServer = data.server;
  status("notice", data.warning ?? "", true);
  el("name").textContent = `${data.displayName} · ${serverLabel(data.server)}`;
  el("login").hidden = true;
  el("account").hidden = el("workspace").hidden = el("home").hidden = false;
  el("navigation").hidden = false;
  request("notifications").then(({ data }) => { canNotify = Boolean(data?.available); });
  loadPage(0);
  loadHome();
};

el("logout").onclick = () => {
  session++;
  issueRequest++;
  currentPage = selected = null;
  shownKeys = "";
  statusOptions = null;
  filterSettings = defaultFilters();
  el("filters").textContent = "Фильтры";
  sortMode = "";
  el("sort").textContent = "Сортировка";
  el("workspace").classList.remove("detail-open", "split");
  listMode = {};
  el("list-title").textContent = "Мои задачи";
  el("jql").value = "";
  el("navigation").hidden = true;
  el("operation").close();
  el("workspace").hidden = el("account").hidden = true;
  resetDashboards();
  resetSheet();
  el("name").textContent = "";
  el("tasks").replaceChildren();
  el("range").textContent = "";
  el("issue").hidden = true;
  el("metadata").replaceChildren();
  el("card-file-list").replaceChildren();
  for (const id of ["issue-key", "summary", "description"]) el(id).textContent = "";
  status("detail-message", "Выберите задачу из списка.");
  resetComments();
  commentDrafts.clear();
  status("notice");
  request("disconnect");
  loadServers();
  el("login").hidden = false;
  el("token").focus();
};

function controls(loading) {
  el("refresh").disabled = loading;
  el("prev").disabled = loading || !currentPage || currentPage.startAt === 0;
  el("next").disabled = loading || !currentPage ||
    currentPage.issues.length === 0 ||
    currentPage.startAt + currentPage.issues.length >= currentPage.total;
}

async function loadPage(start) {
  const generation = session;
  const serial = ++listRequest;
  controls(true);
  // Заполненный список остаётся на месте, иначе строка о загрузке сдвигала бы его.
  const filled = el("tasks").children.length > 0;
  status("list-message", filled ? "" : "Загрузка задач…");
  el("tasks").classList.toggle("loading", filled);
  const source = listMode.jql ?? (listMode.board ? "" : defaultJql);
  const jql = sortMode ? sortedQuery(source, sortMode) : source;
  const { data, error } = await request(listMode.board ? "board_issues" : "list", { start, ...listMode, jql });
  if (session !== generation || serial !== listRequest) return;
  el("tasks").classList.remove("loading");
  if (error) {
    status("list-message", error, true);
    controls(false);
    return;
  }
  if (start > 0 && data.issues.length === 0 && start >= data.total) {
    loadPage(0);
    return;
  }
  currentPage = data;
  // При обновлении того же списка строки не должны появляться заново.
  const keys = data.issues.map(({ key }) => key).join();
  el("tasks").classList.toggle("fresh", keys !== shownKeys);
  shownKeys = keys;
  el("tasks").replaceChildren(...data.issues.map(taskButton));
  const end = data.startAt + data.issues.length;
  el("range").textContent = data.issues.length ? `${data.startAt + 1}–${end} из ${data.total}` : "";
  status("list-message", data.issues.length ? "" : "Задачи не найдены.");
  controls(false);
}

el("refresh").onclick = () => {
  loadPage(currentPage?.startAt ?? 0);
  if (selected) loadIssue(selected, false);
  loadHome();
};
el("prev").onclick = () => loadPage(Math.max(0, currentPage.startAt - currentPage.maxResults));
el("next").onclick = () => loadPage(currentPage.startAt + currentPage.issues.length);

function taskButton({ key, fields }) {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.key = key;
  button.setAttribute("aria-pressed", String(key === selected));

  const line = document.createElement("span");
  line.className = "issue-meta";
  const identifier = document.createElement("span");
  identifier.className = "key";
  identifier.textContent = key;
  const state = document.createElement("span");
  const category = fields.status?.statusCategory?.key;
  state.className = ["indeterminate", "done"].includes(category) ? `chip ${category}` : "chip";
  state.textContent = fields.status?.name ?? "";
  line.append(identifier);
  if (state.textContent) line.append(state);
  button.append(line, document.createTextNode(fields.summary));
  button.onclick = () => loadIssue(key);
  return button;
}

// Jira отдаёт смещение без двоеточия (+0000), а не все WebView его разбирают.
function parseDate(value) {
  return new Date(String(value ?? "").replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
}

function formatDate(value) {
  const date = parseDate(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("ru-RU");
}

function toLocalInput(value) {
  const date = parseDate(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = number => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function toJiraDateTime(text) {
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw new Error("Проверьте дату и время.");
  return date.toISOString().replace("Z", "+0000");
}

const pause = time => new Promise(resolve => setTimeout(resolve, time));

async function loadIssue(key, focus = true) {
  showView("tasks");
  const generation = ++issueRequest;
  selected = key;
  el("workspace").classList.add("detail-open");
  for (const button of el("tasks").children) {
    button.setAttribute("aria-pressed", String(button.dataset.key === key));
  }
  el("workspace").classList.add("split");
  const card = el("issue");
  const answer = request("issue", { key });
  const permissions = request("permissions", { key });
  if (!card.hidden) {
    // Прежняя задача сначала плавно уходит, потом появляется новая.
    card.classList.add("leaving");
    await pause(220);
    if (generation !== issueRequest) return;
  }
  card.hidden = true;
  card.classList.remove("leaving");
  status("detail-message", `Загрузка ${key}…`, false, true);
  const { data, error } = await answer;
  // Кнопки зависят от прав. Немного ждём их, чтобы карточка появилась сразу целиком.
  const rights = error ? null : await Promise.race([permissions, pause(800)]);
  if (generation !== issueRequest) return;
  if (error) {
    status("detail-message", error, true);
    return;
  }

  const { fields } = data;
  el("issue-key").textContent = data.key;
  el("summary").textContent = fields.summary;
  el("description").textContent = fields.description?.trim() || "Описание отсутствует.";
  const rows = [
    ["Статус", fields.status?.name],
    ["Приоритет", fields.priority?.name],
    ["Тип", fields.issuetype?.name],
    ["Исполнитель", fields.assignee?.displayName],
    ["Автор", fields.reporter?.displayName],
    ["Обновлена", formatDate(fields.updated)],
  ];
  el("metadata").replaceChildren();
  for (const [label, value] of rows) {
    if (!value) continue;
    const term = document.createElement("dt");
    const definition = document.createElement("dd");
    term.textContent = label;
    definition.textContent = value;
    el("metadata").append(term, definition);
  }
  status("detail-message");
  renderCardFiles(data);
  resetComments();
  renderActions(data, rights ?? permissions);
  loadComments(data.key);
  card.hidden = false;
  el("detail").scrollTop = 0;
  if (focus) el("summary").focus({ preventScroll: true });
}

el("back-to-list").onclick = () => el("workspace").classList.remove("detail-open");

function setList(title, mode) {
  showView("tasks");
  listMode = mode;
  currentPage = null;
  shownKeys = "";
  el("list-title").textContent = title;
  el("workspace").classList.remove("detail-open");
  el("filters").textContent = mode.jql && filterSettings.statuses.length ? `Фильтры · ${filterSettings.statuses.length}` : "Фильтры";
  el("range").textContent = "";
  el("tasks").replaceChildren();
  loadPage(0);
}

/** Закрывает карточку: снова видны короткий список и статистика под ним. */
function closeIssue() {
  issueRequest++;
  selected = null;
  el("workspace").classList.remove("split", "detail-open");
  el("issue").hidden = true;
  status("detail-message", "Выберите задачу из списка.");
}

el("mine").onclick = () => {
  closeIssue();
  setList("Мои задачи", {});
};
el("sort").onclick = () => operation("Сортировка задач", () => {
  for (const [id, label] of sortOptions) {
    const row = document.createElement("p");
    const choice = button(label, () => {
      sortMode = id;
      el("sort").textContent = "Сортировка ✓";
      dialog.close();
      setList(el("list-title").textContent, listMode);
    });
    choice.setAttribute("aria-pressed", String(sortMode === id));
    row.append(choice);
    operationBody.append(row);
  }
  operationBody.append(button("Как в запросе Jira", () => {
    sortMode = "";
    el("sort").textContent = "Сортировка";
    dialog.close();
    setList(el("list-title").textContent, listMode);
  }));
});

function sortedQuery(jql, mode) {
  const order = sortOptions.find(([id]) => id === mode)?.[2];
  if (!order) return jql;
  const tokens = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\bORDER\s+BY\b/gi;
  for (const match of jql.matchAll(tokens)) {
    if (/^ORDER/i.test(match[0])) return jql.slice(0, match.index).trimEnd() + " ORDER BY " + order;
  }
  return (jql.trim() ? jql.trim() + " " : "") + "ORDER BY " + order;
}

el("filters").onclick = () => operation("Фильтры списка задач", async (run, active, fail) => {
  const checked = new Set(filterSettings.statuses);
  const checkedProjects = new Set(filterSettings.projects);
  const { form, submit } = formWithSave(operationBody, "Применить", () => {
    filterSettings = {
      assignee: assignee.value, statuses: [...checked], projects: [...checkedProjects],
      priority: priority.value.trim(),
    };
    dialog.close();
    setList("Задачи по фильтру", { jql: filterQuery(filterSettings) });
  }, fail);
  const options = (label, items, value) => {
    const input = document.createElement("select");
    for (const [key, text] of items) {
      const option = document.createElement("option");
      option.value = key;
      option.textContent = text;
      input.append(option);
    }
    input.value = value;
    return control(form, label, input);
  };
  const assignee = options("Исполнитель", [
    ["mine", "Назначено мне"], ["any", "Любой"], ["unassigned", "Без исполнителя"],
  ], filterSettings.assignee);
  const statusField = document.createElement("fieldset");
  const legend = document.createElement("legend");
  legend.textContent = "Статусы задач";
  const statusList = document.createElement("div");
  statusList.className = "status-options";
  statusList.textContent = "Загрузка статусов Jira…";
  const statusHint = document.createElement("p");
  statusHint.className = "hint";
  statusHint.textContent = "Если ничего не отмечено, выполненные задачи скрыты.";
  statusField.append(legend, statusHint, statusList);
  form.append(statusField);
  const projectField = document.createElement("fieldset");
  const projectLegend = document.createElement("legend");
  projectLegend.textContent = "Проекты";
  const projectList = document.createElement("div");
  projectList.className = "status-options";
  projectField.append(projectLegend, projectList);
  form.append(projectField);
  function showProjects(projects) {
    projectList.replaceChildren();
    for (const [key, name] of projects) {
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = checkedProjects.has(key);
      checkbox.onchange = () => checkbox.checked ? checkedProjects.add(key) : checkedProjects.delete(key);
      control(projectList, `${name} (${key})`, checkbox);
    }
  }
  const knownProjects = currentServer === mainServer ? projectOptions : [];
  showProjects(knownProjects);
  projectField.append(button("Все проекты", () => {
    checkedProjects.clear();
    for (const item of projectList.querySelectorAll("input")) item.checked = false;
  }));
  const priority = control(form, "Название приоритета", document.createElement("input"));
  priority.maxLength = 100;
  priority.placeholder = "Любой приоритет";
  priority.value = filterSettings.priority;
  form.append(submit, button("Сбросить", () => {
    assignee.value = "mine";
    checked.clear();
    checkedProjects.clear();
    priority.value = "";
    form.requestSubmit(submit);
  }));
  run("projects").then(projects => {
    if (!active() || !Array.isArray(projects)) return;
    const merged = new Map(knownProjects);
    for (const { key, name } of projects) {
      if (key && name) merged.set(key, name);
    }
    showProjects(merged);
  }).catch(() => {});
  try {
    const statuses = statusOptions ?? await run("statuses");
    if (!active()) return;
    statusOptions = statuses;
    const rows = statuses.filter(status => /^\d+$/.test(status.id))
      .sort((left, right) => left.name.localeCompare(right.name, "ru"));
    statusList.replaceChildren();
    for (const status of rows) {
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = checked.has(status.id);
      checkbox.onchange = () => checkbox.checked ? checked.add(status.id) : checked.delete(status.id);
      control(statusList, status.name, checkbox);
    }
    if (!rows.length) statusList.textContent = "Jira не вернула список статусов.";
  } catch (error) {
    statusList.textContent = "Не удалось загрузить статусы.";
    fail(error);
  }
});

function filterQuery(filters) {
  const escape = value => '"' + value.replace(/[\\"]/g, char => "\\" + char) + '"';
  const terms = [];
  if (filters.assignee === "mine") terms.push("assignee = currentUser()");
  if (filters.assignee === "unassigned") terms.push("assignee IS EMPTY");
  const statuses = filters.statuses.filter(id => /^\d+$/.test(id));
  terms.push(statuses.length ? "status in (" + statuses.join(", ") + ")" : unfinished);
  if (filters.projects.length) terms.push("project in (" + filters.projects.map(escape).join(", ") + ")");
  if (filters.priority) terms.push("priority = " + escape(filters.priority));
  return terms.join(" AND ") + " ORDER BY updated DESC, key DESC";
}

function looksLikeJql(text) {
  const field = String.raw`(?:"[^"]+"|'[^']+'|cf\[\d+\]|[\p{L}_][\p{L}\p{N}_.]*)`;
  const operator = String.raw`(?:\s*(?:!?[=~]|[<>]=?)|\s+(?:not\s+)?in\s*[(]|\s+in\s+\w+\(|\s+is\s+(?:not\s+)?(?:empty|null)(?=[\s)]|$))`;
  const history = String.raw`(?:status|assignee|priority|reporter|resolution|fixVersion)\s+(?:was|changed)(?=\s|$)`;
  return new RegExp(String.raw`^\s*(?:order\s+by\s|(?:\(\s*|not\s+|!\s*)*(?:${field}${operator}|${history}))`, "iu").test(text);
}

// В text ~ "…" служебные символы Lucene ломают запрос, поэтому остаются только слова.
function textQuery(text) {
  const words = text.toLowerCase().match(/[\p{L}\p{N}_]+(?:[-.@][\p{L}\p{N}_]+)*/gu);
  return words ? `text ~ "${words.join(" ")}" ORDER BY updated DESC, key DESC` : null;
}

el("query").onsubmit = event => {
  event.preventDefault();
  const value = el("jql").value.trim();
  if (/^[a-z][a-z0-9_]*-\d+$/i.test(value)) loadIssue(value.toUpperCase());
  else if (value) {
    const jql = looksLikeJql(value) ? value : textQuery(value);
    if (jql) setList("Результаты поиска", { jql });
    else status("list-message", "Введите слово, ключ задачи или JQL.", true);
  }
};

function button(label, run) {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = label;
  node.onclick = run;
  return node;
}

const dialog = el("operation");
const operationBody = el("operation-body");
let operationId = 0;
dialog.addEventListener("close", () => operationId++);
el("operation-close").onclick = () => dialog.close();

function operation(title, render) {
  const id = ++operationId;
  el("operation-title").textContent = title;
  operationBody.replaceChildren();
  status("operation-error");
  if (!dialog.open) dialog.showModal();
  operationBody.scrollTop = 0;
  const active = () => dialog.open && operationId === id;
  const run = async (action, args) => {
    const result = await request(action, args);
    if (!active()) return;
    if (result.error) throw new Error(result.error);
    return result.data;
  };
  const fail = error => { if (active()) status("operation-error", error.message, true); };
  Promise.resolve().then(() => render(run, active, fail)).catch(fail);
}

function control(parent, label, node) {
  const wrapper = document.createElement("label");
  wrapper.append(document.createTextNode(label), node);
  parent.append(wrapper);
  return node;
}

function select(values, label = entry => entry.name) {
  const node = document.createElement("select");
  values.forEach((value, index) => {
    const option = document.createElement("option");
    option.value = String(index);
    option.textContent = label(value);
    node.append(option);
  });
  node.disabled = values.length === 0;
  return node;
}

function formWithSave(container, caption, save, fail) {
  const form = document.createElement("form");
  const submit = document.createElement("button");
  submit.className = "primary";
  submit.textContent = caption;
  container.append(form);
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    el("operation-close").disabled = true;
    status("operation-error");
    try {
      await save();
    } catch (error) {
      fail(error);
    } finally {
      submit.disabled = false;
      el("operation-close").disabled = false;
    }
  };
  return { form, submit };
}

dialog.addEventListener("cancel", event => {
  if (el("operation-close").disabled) event.preventDefault();
});

function fieldValue(value) {
  if (value && typeof value === "object") return JSON.stringify(value);
  return value == null ? "" : String(value);
}

function fieldControls(form, definitions, existing = {}) {
  const readers = [];
  for (const [key, field] of Object.entries(definitions)) {
    if (key === "project" || key === "issuetype") continue;
    if (field.operations && !field.operations.includes("set")) continue;
    const schema = field.schema ?? {};
    const choices = field.allowedValues ?? [];
    const initial = existing[key] ?? field.defaultValue;
    const isArray = schema.type === "array";
    let node, read;
    if (choices.length && !choices.some(choice => choice?.children?.length)) {
      node = select(choices, choice => choice?.name ?? choice?.value ?? String(choice));
      const wire = choice => {
        if (choice === null || typeof choice !== "object") return choice;
        if (schema.type === "user") return { name: choice.name };
        return choice.id != null ? { id: String(choice.id) } : { value: choice.value };
      };
      const identity = choice => String(choice?.id ?? choice?.name ?? choice?.value ?? choice);
      node.multiple = isArray;
      if (!isArray) {
        const empty = document.createElement("option");
        empty.value = "";
        empty.textContent = "Выберите…";
        node.prepend(empty);
        node.value = "";
      }
      const defaults = Array.isArray(initial) ? initial : [initial];
      for (const option of node.options) {
        if (option.value !== "") option.selected = defaults.some(value => value != null && identity(value) === identity(choices[Number(option.value)]));
      }
      read = () => isArray
        ? Array.from(node.selectedOptions, option => wire(choices[Number(option.value)]))
        : node.value === "" ? null : wire(choices[Number(node.value)]);
    } else {
      const plain = schema.type === "string" || !schema.type;
      const numeric = schema.type === "number";
      const user = schema.type === "user";
      const date = schema.type === "date";
      const moment = schema.type === "datetime";
      const labels = isArray && schema.items === "string";
      const structured = !plain && !numeric && !user && !date && !moment && !labels;
      node = document.createElement((plain && key === "description") || structured ? "textarea" : "input");
      if (node.tagName === "INPUT" && numeric) { node.type = "number"; node.step = "any"; }
      if (node.tagName === "INPUT" && date) node.type = "date";
      if (moment) node.type = "datetime-local";
      if (structured) node.placeholder = "Значение в формате JSON";
      if (user) node.placeholder = "Имя пользователя Jira";
      if (labels) node.placeholder = "Через запятую";
      node.value = moment ? toLocalInput(initial) : user ? initial?.name ?? "" : labels && Array.isArray(initial) ? initial.join(", ") : fieldValue(initial);
      read = () => {
        const text = node.value.trim();
        if (!text) return plain ? "" : labels ? [] : null;
        if (numeric) return Number(text);
        if (moment) return toJiraDateTime(text);
        if (user) return { name: text };
        if (labels) return text.split(",").map(part => part.trim()).filter(Boolean);
        if (!structured) return node.value;
        try { return JSON.parse(text); } catch { throw new Error(`${field.name ?? key}: проверьте JSON.`); }
      };
    }
    node.required = Boolean(field.required && !field.hasDefaultValue && !(key in existing));
    control(form, field.name ?? key, node);
    const original = node.multiple ? Array.from(node.selectedOptions, option => option.value).join(",") : node.value;
    readers.push(fields => {
      const value = node.multiple ? Array.from(node.selectedOptions, option => option.value).join(",") : node.value;
      if (value !== original || (!(key in existing) && (value !== "" || node.required))) fields[key] = read();
    });
  }
  return () => {
    const fields = {};
    readers.forEach(read => read(fields));
    return fields;
  };
}

const permissionLabels = {
  BROWSE_PROJECTS:"Просмотр", CREATE_ISSUES:"Создание задач", EDIT_ISSUES:"Редактирование",
  TRANSITION_ISSUES:"Смена статуса", ASSIGN_ISSUES:"Назначение исполнителя",
  ADD_COMMENTS:"Добавление комментариев", CREATE_ATTACHMENTS:"Добавление вложений",
  WORK_ON_ISSUES:"Учёт времени", DELETE_ISSUES:"Удаление задач", LINK_ISSUES:"Связи задач",
};

function permissionPanel(key) {
  operation(`Права для ${key}`, async (run, active) => {
    const data = await run("permissions", { key });
    if (!active()) return;
    for (const [id, label] of Object.entries(permissionLabels)) {
      const row = document.createElement("p");
      const value = data.permissions?.[id]?.havePermission;
      row.textContent = `${label} — ${value === true ? "разрешено" : value === false ? "запрещено" : "нет данных"}`;
      operationBody.append(row);
    }
  });
}

function saved(key) {
  dialog.close();
  loadPage(currentPage?.startAt ?? 0);
  loadIssue(key, false);
}

/** reply содержит права пользователя или обещание, если Jira ещё не ответила. */
async function renderActions(issue, reply) {
  const { key } = issue;
  const serial = issueRequest;
  const target = el("issue-actions");
  target.replaceChildren();
  status("action-message", reply instanceof Promise ? "Проверка прав…" : "");
  const { data, error } = reply instanceof Promise ? await reply : reply;
  if (serial !== issueRequest) return;
  status("action-message", error || "", Boolean(error));
  const can = id => data?.permissions?.[id]?.havePermission === true;
  if (can("ADD_COMMENTS")) commentForm(key);
  if (can("WORK_ON_ISSUES")) {
    const log = button("Списать время", () => logTime({ key, summary: issue.fields.summary }));
    log.className = "primary";
    target.append(log);
  }
  if (can("TRANSITION_ISSUES")) target.append(button("Сменить статус", () => transitionIssue(key)));
  if (can("EDIT_ISSUES")) target.append(button("Редактировать", () => editIssue(issue)));
  if (can("ASSIGN_ISSUES")) target.append(button("Назначить", () => assignment(key)));
  target.append(moreButton(() => [
    ["Вложения", () => attachments(issue, can("CREATE_ATTACHMENTS"))],
    ["Связи задач", () => issueLinks(issue, can("LINK_ISSUES"))],
    ["Права в Jira", () => permissionPanel(key)],
  ]));
}

/** Открывает панель под кнопкой, повторное нажатие её закрывает. */
function dropdown(anchor, panel, opened) {
  const isOpen = () => anchor.getAttribute("aria-expanded") === "true";
  let pressedOpen = false;
  anchor.setAttribute("aria-expanded", "false");
  // Браузер закрывает панель раньше, чем приходит click, поэтому состояние запоминаем при нажатии.
  anchor.onpointerdown = () => { pressedOpen = isOpen(); };
  anchor.onclick = () => {
    const close = pressedOpen || isOpen();
    pressedOpen = false;
    if (close) {
      panel.hidePopover();
      return;
    }
    opened();
    const place = anchor.getBoundingClientRect();
    const width = document.documentElement.clientWidth;
    panel.style.top = `${place.bottom + 8}px`;
    panel.style.right = `${Math.min(Math.max(12, width - place.right), Math.max(12, width - panel.offsetWidth - 12))}px`;
    const watch = event => {
      const open = event.newState === "open";
      anchor.setAttribute("aria-expanded", String(open));
      if (open) return;
      panel.removeEventListener("beforetoggle", watch);
    };
    panel.addEventListener("beforetoggle", watch);
    panel.showPopover();
  };
}

function moreButton(items) {
  const anchor = button("Ещё");
  anchor.className = "caret";
  setUpMore(anchor, items);
  return anchor;
}

function setUpMore(anchor, items) {
  const panel = el("menu");
  dropdown(anchor, panel, () => panel.replaceChildren(...items().map(([label, run]) => button(label, () => {
    panel.hidePopover();
    run();
  }))));
}

function issueLinks(issue, canLink) {
  operation(`Связи задачи ${issue.key}`, async (run, active, fail) => {
    for (const link of issue.fields.issuelinks ?? []) {
      const other = link.outwardIssue ?? link.inwardIssue;
      if (!other?.key) continue;
      const relation = link.outwardIssue ? link.type?.outward : link.type?.inward;
      const row = document.createElement("p");
      row.append(button(`${relation ?? "Связь"} · ${other.key}`, () => {
        dialog.close();
        loadIssue(other.key);
      }));
      operationBody.append(row);
    }
    if (!canLink) return;
    const data = await run("link_types");
    if (!active()) return;
    const options = (data.issueLinkTypes ?? []).flatMap(type => [
      { id: Number(type.id), reverse: false, name: type.outward },
      { id: Number(type.id), reverse: true, name: type.inward },
    ]);
    if (!options.length) return;
    const { form, submit } = formWithSave(operationBody, "Создать связь", async () => {
      const chosen = options[choice.value];
      await run("create_link", {
        key: issue.key, other: other.value.trim().toUpperCase(),
        link_type: chosen.id, reverse: chosen.reverse,
      });
      if (active()) saved(issue.key);
    }, fail);
    const choice = control(form, "Тип связи", select(options));
    const other = control(form, "Ключ связанной задачи", document.createElement("input"));
    other.required = true;
    form.append(submit);
  });
}

function renderCardFiles(issue) {
  const generation = issueRequest;
  const active = () => issueRequest === generation;
  const files = issue.fields.attachment ?? [];
  el("card-files").hidden = !files.length;
  status("file-message");
  el("card-file-list").replaceChildren(...files.map(file => fileRow(
    file, async (action, args) => {
      const reply = await request(action, args);
      if (reply.error) throw new Error(reply.error);
      return reply.data;
    },
    active,
    error => { if (active()) status("file-message", error.message, true); },
  )));
}

function fileRow(file, run, active, fail) {
  const row = document.createElement("div");
  row.className = "file-row";
  const name = document.createElement("span");
  name.className = "file-name";
  name.textContent = `${file.filename} · ${Math.ceil(file.size / 1024)} КиБ`;
  row.append(name);
  const args = { attachment: Number(file.id) };
  const tooLarge = file.size > 8 * 1024 * 1024;
  const viewable = /\.(pdf|docx|xlsx|pptx|odt|ods|odp|tif|tiff|csv|rtf|png|jpg|jpeg|gif|webp|bmp|txt|log|md)$/i.test(file.filename);
  function fileButton(label, action, done) {
    const control = button(label, async () => {
      control.disabled = true;
      const previous = control.textContent;
      control.textContent = "Загрузка…";
      try {
        const data = await run(action, args);
        if (active() && done) done(data);
      } catch (error) { fail(error); }
      finally { control.textContent = previous; control.disabled = tooLarge; }
    });
    control.disabled = tooLarge;
    control.setAttribute("aria-label", label + " " + file.filename);
    row.append(control);
  }
  if (document.body.classList.contains("mobile-client")) {
    const image = /\.(png|jpe?g|gif|webp|bmp)$/i.test(file.filename);
    const text = /\.(txt|log|md|csv)$/i.test(file.filename);
    if (image || text) {
      fileButton("Просмотр", "download", data => {
        operation(data.filename, () => {
          const bytes = Uint8Array.from(atob(data.encoded), character => character.charCodeAt(0));
          if (text) {
            const preview = document.createElement("pre");
            preview.className = "attachment-text";
            preview.textContent = new TextDecoder().decode(bytes);
            operationBody.append(preview);
            return;
          }
          const suffix = data.filename.split(".").at(-1).toLowerCase();
          const type = suffix === "jpg" ? "jpeg" : suffix;
          const url = URL.createObjectURL(new Blob([bytes], { type: "image/" + type }));
          const preview = document.createElement("img");
          preview.alt = data.filename;
          preview.src = url;
          dialog.addEventListener("close", () => URL.revokeObjectURL(url), { once: true });
          operationBody.append(preview);
        });
      });
    }
  } else if (viewable) {
    fileButton("Открыть", "open_attachment");
  }
  fileButton("Скачать", "download", data => {
    const bytes = Uint8Array.from(atob(data.encoded), character => character.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = data.filename;
    row.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });
  if (tooLarge) {
    const note = document.createElement("small");
    note.textContent = "Файл превышает лимит клиента 8 МиБ.";
    row.append(note);
  }
  return row;
}

function attachments(issue, canUpload) {
  operation(`Вложения к ${issue.key}`, (run, active, fail) => {
    const files = issue.fields.attachment ?? [];
    operationBody.append(...files.map(file => fileRow(file, run, active, fail)));
    const hint = document.createElement("p");
    hint.textContent = files.length ? "Лимит клиента — 8 МиБ на файл." : "Вложений нет. Лимит клиента — 8 МиБ на файл.";
    operationBody.append(hint);
    if (!canUpload) return;
    const { form, submit } = formWithSave(operationBody, "Прикрепить файл", async () => {
      const file = picker.files[0];
      if (!file || file.size > 8 * 1024 * 1024) throw new Error("Выберите файл размером до 8 МиБ.");
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error("Не удалось прочитать файл."));
        reader.readAsDataURL(file);
      });
      await run("upload", { key: issue.key, filename: file.name, encoded: data.slice(data.indexOf(",") + 1) });
      if (active()) saved(issue.key);
    }, fail);
    const picker = control(form, "Добавить вложение", document.createElement("input"));
    picker.type = "file";
    picker.required = true;
    form.append(submit);
  });
}

function editIssue({ key }) {
  operation(`Редактирование ${key}`, async (run, active, fail) => {
    const meta = await run("edit_fields", { key });
    if (!active()) return;
    const definitions = meta.fields ?? {};
    const current = await run("editable_values", { key, fields: Object.keys(definitions) });
    if (!active()) return;
    const { form, submit } = formWithSave(operationBody, "Сохранить", async () => {
      const fields = read();
      if (!Object.keys(fields).length) throw new Error("Измените хотя бы одно поле.");
      await run("edit", { key, fields });
      if (active()) saved(key);
    }, fail);
    const read = fieldControls(form, definitions, current.fields ?? {});
    form.append(submit);
  });
}

function transitionIssue(key) {
  operation(`Смена статуса ${key}`, async (run, active, fail) => {
    const data = await run("transitions", { key });
    if (!active()) return;
    const values = data.transitions ?? [];
    if (!values.length) { operationBody.textContent = "Jira не вернула доступных переходов."; return; }
    const { form, submit } = formWithSave(operationBody, "Применить переход", async () => {
      const transition = Number(values[choice.value].id);
      await run("transition", { key, transition, fields: read() });
      if (active()) saved(key);
    }, fail);
    const choice = control(form, "Переход", select(values, value => `${value.name} → ${value.to?.name ?? "—"}`));
    const fields = document.createElement("div");
    form.append(fields, submit);
    let read;
    choice.onchange = () => {
      fields.replaceChildren();
      read = fieldControls(fields, values[choice.value].fields ?? {});
    };
    choice.onchange();
  });
}

async function loadComments(key, start = 0) {
  const generation = issueRequest;
  const more = el("more-comments");
  more.disabled = true;
  status("comment-message", "Загрузка комментариев…");
  const { data, error } = await request("comments", { key, start });
  if (generation !== issueRequest) return;
  more.disabled = false;
  if (error) {
    more.hidden = false;
    more.textContent = "Повторить";
    more.onclick = () => loadComments(key, start);
    status("comment-message", error, true);
    return;
  }
  const items = data.comments ?? [];
  const entries = items.map(item => {
    const entry = document.createElement("article");
    const author = document.createElement("strong");
    author.textContent = item.author?.displayName ?? "Пользователь Jira";
    const when = document.createElement("small");
    when.className = "muted";
    when.textContent = item.created ? ` · ${formatDate(item.created)}` : "";
    if (item.updated && item.updated !== item.created) when.textContent += ` · изменён ${formatDate(item.updated)}`;
    entry.append(author, when, document.createTextNode(`\n${item.body ?? ""}`));
    return entry;
  });
  if (start === 0) el("comment-list").replaceChildren(...entries);
  else el("comment-list").append(...entries);
  const end = start + items.length;
  el("comments-title").textContent = data.total ? `Комментарии (${data.total})` : "Комментарии";
  status("comment-message", end ? "" : "Комментариев нет.");
  more.hidden = !items.length || end >= data.total;
  more.textContent = "Показать ещё";
  more.onclick = () => loadComments(key, end);
}

function resetComments() {
  el("comments-title").textContent = "Комментарии";
  el("comment-form").replaceChildren();
  el("comment-list").replaceChildren();
  el("more-comments").hidden = true;
  status("comment-message");
}

// Пустое поле или нетронутый шаблон заменяется, свой текст сохраняется.
function withTemplate(current, template) {
  const text = current.trim();
  if (!text || commentTemplates.some(([, known]) => known === text)) return template;
  return `${current.trimEnd()}\n\n${template}`;
}

function commentForm(key) {
  const generation = issueRequest;
  const form = document.createElement("form");
  const template = control(form, "Шаблон ответа", document.createElement("select"));
  for (const [label, value] of [["Без шаблона", ""], ...commentTemplates]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    template.append(option);
  }
  const body = control(form, "Новый комментарий", document.createElement("textarea"));
  const fit = () => {
    body.style.height = "auto";
    body.style.height = `${Math.min(Math.max(body.scrollHeight + 2, 84), 420)}px`;
  };
  template.onchange = () => {
    if (!template.value) return;
    body.value = withTemplate(body.value, template.value);
    template.value = "";
    body.oninput();
    body.focus();
  };
  body.required = true;
  body.value = commentDrafts.get(key) ?? "";
  body.oninput = () => {
    commentDrafts.set(key, body.value);
    fit();
  };
  const submit = document.createElement("button");
  submit.className = "primary";
  submit.textContent = "Добавить комментарий";
  form.append(submit);
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled || !body.value.trim()) return;
    submit.disabled = body.disabled = true;
    const { error } = await request("add_comment", { key, body: body.value });
    submit.disabled = body.disabled = false;
    if (!error) commentDrafts.delete(key);
    if (generation !== issueRequest) return;
    if (error) {
      status("comment-message", error, true);
      return;
    }
    body.value = "";
    fit();
    loadComments(key);
  };
  el("comment-form").replaceChildren(form);
  fit();
}

function assignment(key) {
  operation(`Исполнитель ${key}`, (run, active, fail) => {
    let users = [];
    const search = document.createElement("input");
    control(operationBody, "Имя или логин", search);
    const choices = document.createElement("div");
    operationBody.append(button("Найти пользователей", async () => {
      const term = search.value.trim();
      if (!term) return;
      try {
        const result = await run("assignable", { key, name: term });
        if (active()) render(result);
      } catch (error) { fail(error); }
    }), choices);
    function render(result) {
      users = [{ name: null, displayName: "Без исполнителя" }, ...result.filter(user => user.name)];
      choices.replaceChildren();
      const { form, submit } = formWithSave(choices, "Назначить", async () => {
        await run("assign", { key, name: users[choice.value].name });
        if (active()) saved(key);
      }, fail);
      const choice = control(form, "Исполнитель", select(users, user => user.displayName));
      form.append(submit);
    }
    render([]);
  });
}

el("new-issue").onclick = () => operation("Создание задачи", async (run, active, fail) => {
  const projects = await run("projects");
  if (!active()) return;
  if (!projects.length) { operationBody.textContent = "Нет доступных проектов."; return; }
  const area = document.createElement("div");
  const projectChoice = control(operationBody, "Проект", select(projects, project => `${project.key} · ${project.name}`));
  operationBody.append(area);
  let revision = 0;
  async function loadTypes() {
    const serial = ++revision;
    const project = Number(projects[projectChoice.value].id);
    area.textContent = "Загрузка типов…";
    const data = await run("create_types", { project });
    if (!active() || serial !== revision) return;
    const types = (data.values ?? data.issueTypes ?? []).filter(type => !type.subtask);
    area.replaceChildren();
    if (!types.length) { area.textContent = "Jira не вернула доступных типов задач."; return; }
    const typeChoice = control(area, "Тип задачи", select(types));
    const editor = document.createElement("div");
    area.append(editor);
    let version = 0;
    async function loadFields() {
      const stamp = ++version;
      const issue_type = Number(types[typeChoice.value].id);
      editor.textContent = "Загрузка полей…";
      const meta = await run("create_fields", { project, issue_type });
      if (!active() || serial !== revision || stamp !== version) return;
      const entries = meta.fields ?? meta.values ?? {};
      const definitions = Array.isArray(entries)
        ? Object.fromEntries(entries.map(field => [field.fieldId ?? field.key, field]).filter(([id]) => id))
        : entries;
      editor.replaceChildren();
      const { form, submit } = formWithSave(editor, "Создать", async () => {
        projectChoice.disabled = typeChoice.disabled = true;
        try {
          const result = await run("create", { project, issue_type, fields: read() });
          if (active()) saved(result.key);
        } finally {
          projectChoice.disabled = typeChoice.disabled = false;
        }
      }, fail);
      const read = fieldControls(form, definitions);
      form.append(submit);
    }
    typeChoice.onchange = () => loadFields().catch(fail);
    await loadFields();
  }
  projectChoice.onchange = () => loadTypes().catch(fail);
  await loadTypes();
});

el("boards").onclick = () => operation("Доски Jira", async (run, active, fail) => {
  const search = document.createElement("input");
  search.type = "search";
  search.className = "search";
  search.placeholder = "Поиск по названию";
  search.setAttribute("aria-label", "Поиск доски по названию");
  const list = document.createElement("div");
  const more = button("Показать ещё", () => load(false).catch(fail));
  more.className = "wide";
  more.hidden = true;
  const message = document.createElement("p");
  message.className = "muted";
  operationBody.append(search, list, message, more);
  search.focus();

  let favorites = [];
  let boards = [];
  let serial = 0;
  let timer;

  function row(board) {
    const favorite = favorites.some(({ id }) => id === board.id);
    const node = document.createElement("div");
    node.className = "board";
    const open = button("", () => {
      dialog.close();
      setList(board.name, { board: board.id });
    });
    open.className = "board-open";
    const name = document.createElement("span");
    name.textContent = board.name;
    const kind = document.createElement("small");
    kind.className = "muted";
    kind.textContent = { scrum: "Scrum", kanban: "Kanban" }[board.type] ?? "";
    open.append(name, kind);
    const star = button(favorite ? "★" : "☆", async () => {
      star.disabled = true;
      try {
        const { id, name, type = "" } = board;
        const saved = await run("set_favorite_board", { board: { id, name, type }, favorite: !favorite });
        if (!active()) return;
        favorites = saved;
        render();
      } catch (error) {
        star.disabled = false;
        fail(error);
      }
    });
    star.className = "star";
    star.title = favorite ? "Убрать из избранного" : "В избранное";
    star.setAttribute("aria-label", `${star.title}: ${board.name}`);
    star.setAttribute("aria-pressed", String(favorite));
    node.append(open, star);
    return node;
  }

  function group(title, items) {
    if (!items.length) return [];
    const heading = document.createElement("h3");
    heading.className = "group";
    heading.textContent = title;
    const rows = document.createElement("div");
    rows.className = "rows";
    rows.append(...items.map(row));
    return [heading, rows];
  }

  function render() {
    const groups = boardGroups(favorites, boards, search.value);
    list.replaceChildren(...group("Избранное", groups.favorites), ...group("Все доски", groups.others));
    return groups.favorites.length + groups.others.length;
  }

  async function load(fresh) {
    const stamp = ++serial;
    const start = fresh ? 0 : boards.length;
    more.disabled = true;
    message.textContent = "Загрузка досок…";
    let data;
    try {
      data = await run("boards", { start, name: search.value.trim() });
    } catch (error) {
      if (stamp === serial) {
        message.textContent = "";
        more.disabled = false;
      }
      throw error;
    }
    if (!active() || stamp !== serial) return;
    const values = data.values ?? [];
    boards = fresh ? values : [...boards, ...values];
    status("operation-error");
    const shown = render();
    message.textContent = shown ? "" : search.value.trim() ? "Ничего не найдено." : "Нет доступных досок.";
    more.disabled = false;
    more.hidden = !values.length || Boolean(data.isLast);
  }

  search.oninput = () => {
    render();
    clearTimeout(timer);
    timer = setTimeout(() => { if (active()) load(true).catch(fail); }, 300);
  };
  favorites = await run("favorite_boards") ?? [];
  if (!active()) return;
  render();
  await load(true);
});

function boardGroups(favorites, boards, text) {
  const term = text.trim().toLowerCase();
  const matches = ({ name }) => name.toLowerCase().includes(term);
  const chosen = new Set(favorites.map(({ id }) => id));
  return {
    favorites: favorites.filter(matches),
    others: boards.filter(board => !chosen.has(board.id) && matches(board)),
  };
}

const showNotifications = () => operation("Уведомления", async (run, active, fail) => {
  const { enabled } = await run("notifications");
  if (!active()) return;
  const row = document.createElement("label");
  row.className = "check";
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = enabled;
  box.onchange = async () => {
    box.disabled = true;
    try { await run("set_notifications", { enabled: box.checked }); }
    catch (error) { fail(error); }
    box.disabled = false;
  };
  row.append(box, document.createTextNode("Сообщать о новых комментариях к моим задачам"));
  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = "Deonix Desk проверяет задачи раз в минуту, пока программа открыта и вы подключены. Окно можно свернуть. О ваших собственных комментариях программа не сообщает.";
  operationBody.append(row, hint, button("Показать пробное уведомление", async () => {
    status("operation-error");
    try { await run("test_notification"); } catch (error) { fail(error); }
  }));
});

window.commentAdded = key => {
  if (key && key === selected && !el("issue").hidden) loadComments(key);
};

window.openIssue = key => {
  if (key && el("login").hidden) loadIssue(key);
};

const checkApi = () => operation("Доступ к API Jira", async (run, active) => {
  operationBody.textContent = "Проверка API с вашей учётной записью…";
  const checks = await run("api_access");
  if (!active()) return;
  operationBody.replaceChildren();
  for (const { label, error, enabled } of checks) {
    const row = document.createElement("p");
    const state = error ?? (enabled === false ? "API отвечает, вложения выключены" : "доступно для чтения");
    row.textContent = `${label} — ${state}`;
    operationBody.append(row);
  }
});

let canNotify = false;
setUpMore(el("more"), () => [
  ...canNotify ? [["Уведомления", showNotifications]] : [],
  ["Проверить API", checkApi],
  ["Оформление", () => el("appearance").onclick()],
]);

let toastTimer;

/** Короткое сообщение внизу окна. */
function toast(text) {
  const box = el("toast");
  box.textContent = text;
  box.showPopover?.();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.hidePopover?.(), 4000);
}

// Высота окна меняется плавно, когда в нём появляется или исчезает содержимое.
let dialogHeight = 0;
let dialogGrowth = null;
if (window.ResizeObserver) {
  new ResizeObserver(() => {
    if (dialogGrowth) return;
    const height = dialog.open ? dialog.offsetHeight : 0;
    const from = dialogHeight;
    dialogHeight = height;
    // Мелкие шаги даёт раскрытие полей, оно плавное само по себе.
    if (!from || !height || Math.abs(height - from) < 60 || calmMotion()) return;
    dialogGrowth = dialog.animate([{ height: `${from}px` }, { height: `${height}px` }], { duration: 220, easing: "ease-out" });
    dialogGrowth.onfinish = dialogGrowth.oncancel = () => {
      dialogGrowth = null;
      dialogHeight = dialog.open ? dialog.offsetHeight : 0;
    };
  }).observe(dialog);
}

const calmMotion = () => Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);

const backgrounds = [
  ["glow", "Цветные пятна"], ["gradient", "Плывущий градиент"], ["dots", "Точки"], ["grid", "Сетка"], ["plain", "Без фона"],
];
let appearance = { background: "plain", motion: true };

function applyAppearance(next) {
  const layer = el("backdrop");
  layer.classList.toggle("still", !next.motion);
  if (next.background !== appearance.background) {
    layer.classList.add("faded");
    setTimeout(() => {
      layer.dataset.bg = appearance.background;
      layer.classList.remove("faded");
    }, 200);
  }
  appearance = next;
}

el("appearance").onclick = () => operation("Оформление", (run, active, fail) => {
  const save = change => {
    applyAppearance({ ...appearance, ...change });
    for (const tile of tiles.children) tile.setAttribute("aria-pressed", String(tile.dataset.id === appearance.background));
    motion.disabled = appearance.background === "plain";
    run("set_appearance", { appearance }).catch(fail);
  };
  const tiles = document.createElement("div");
  tiles.className = "bg-choices";
  tiles.append(...backgrounds.map(([id, label]) => {
    const tile = button("", () => save({ background: id }));
    tile.dataset.id = id;
    tile.setAttribute("aria-pressed", String(id === appearance.background));
    const sample = document.createElement("span");
    sample.className = "backdrop still";
    sample.dataset.bg = id;
    sample.append(...[1, 2, 3].map(() => document.createElement("i")));
    const caption = document.createElement("span");
    caption.textContent = label;
    tile.append(sample, caption);
    return tile;
  }));
  const row = document.createElement("label");
  row.className = "check";
  const motion = document.createElement("input");
  motion.type = "checkbox";
  motion.checked = appearance.motion;
  motion.disabled = appearance.background === "plain";
  motion.onchange = () => save({ motion: motion.checked });
  row.append(motion, document.createTextNode("Движение фона"));
  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = calmMotion()
    ? "В настройках Windows отключены эффекты анимации, поэтому фон сейчас неподвижен."
    : "Выбор сохранится. Если окном не пользуются больше минуты, фон замирает и не нагружает компьютер.";
  operationBody.append(tiles, row, hint);
});

// Фон замирает, если окно скрыто или им не пользуются больше минуты.
let idleTimer;
const watchFocus = () => {
  const layer = el("backdrop").classList;
  clearTimeout(idleTimer);
  layer.toggle("idle", document.hidden);
  if (!document.hidden && !document.hasFocus()) idleTimer = setTimeout(() => layer.add("idle"), 60000);
};
for (const name of ["focus", "blur"]) window.addEventListener(name, watchFocus);
document.addEventListener("visibilitychange", watchFocus);

loadServers();
request("appearance").then(({ data }) => { if (data) applyAppearance(data); });
