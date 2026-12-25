use crate::{
    store::{Appearance, Board, Store, CAN_SAVE_TOKENS},
    watch::{Notice, Notifier, Watcher},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{blocking, header, Url};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io::Read,
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};

const PAGE_SIZE: u64 = 30;
const FIELDS: &str = "summary,status,priority,updated";
const MAX_ATTACHMENT: usize = 8 * 1024 * 1024;
// Общие 20 секунд малы для отправки 8 МиБ через медленный VPN.
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(180);
const PREFETCH_FILE: usize = 2 * 1024 * 1024;
const PREFETCH_TOTAL: usize = 6 * 1024 * 1024;
const NOT_FOUND: &str = "Задача или адрес API недоступны.";
const TIMED_OUT: &str = "Jira не ответила вовремя. Попробуйте ещё раз.";

#[derive(Deserialize)]
pub struct Request {
    id: u32,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum Action {
    Servers,
    ForgetServer {
        server: String,
    },
    /// Открывает в браузере страницу Jira, где создают токен.
    OpenTokenPage {
        server: String,
    },
    Connect {
        server: String,
        /// Пустой токен означает «взять сохранённый».
        token: String,
        remember: bool,
    },
    Disconnect,
    List {
        start: u64,
        jql: Option<String>,
    },
    Issue {
        key: String,
    },
    Permissions {
        key: String,
    },
    EditFields {
        key: String,
    },
    EditableValues {
        key: String,
        fields: Vec<String>,
    },
    Edit {
        key: String,
        fields: serde_json::Map<String, Value>,
    },
    Transitions {
        key: String,
    },
    Transition {
        key: String,
        transition: u64,
        fields: serde_json::Map<String, Value>,
    },
    Comments {
        key: String,
        start: u64,
    },
    AddComment {
        key: String,
        body: String,
    },
    Assign {
        key: String,
        name: Option<String>,
    },
    Assignable {
        key: String,
        name: String,
    },
    Projects,
    CreateTypes {
        project: u64,
    },
    CreateFields {
        project: u64,
        issue_type: u64,
    },
    Create {
        project: u64,
        issue_type: u64,
        fields: serde_json::Map<String, Value>,
    },
    Boards {
        start: u64,
        name: String,
    },
    FavoriteBoards,
    SetFavoriteBoard {
        board: Board,
        favorite: bool,
    },
    Notifications,
    SetNotifications {
        enabled: bool,
    },
    TestNotification,
    ApiAccess,
    Statuses,
    BoardIssues {
        board: u64,
        start: u64,
        jql: Option<String>,
    },
    LogTime(LogTime),
    /// Отправляет период табеля на утверждение.
    SubmitPeriod {
        date: String,
        reviewer: String,
        comment: String,
    },
    Appearance,
    SetAppearance {
        appearance: Appearance,
    },
    Upload {
        key: String,
        filename: String,
        encoded: String,
    },
    Download {
        attachment: u64,
    },
    OpenAttachment {
        attachment: u64,
    },
    RememberDashboard {
        dashboard: String,
    },
    /// Гаджеты под списком задач.
    Home,
    SetHome {
        gadgets: Vec<Value>,
    },
    LinkTypes,
    CreateLink {
        key: String,
        other: String,
        link_type: u64,
        reverse: bool,
    },
    #[serde(untagged)]
    Report(Report),
}

/// Запись отработанного времени. Без даты окончания записывается один день.
#[derive(Deserialize)]
struct LogTime {
    key: String,
    /// Дата вида 2026-12-25.
    date: String,
    end_date: Option<String>,
    /// Та же дата со временем и часовым поясом, как её принимает сама Jira.
    started: String,
    seconds: u64,
    comment: String,
    remaining: Option<u64>,
    /// Поля Tempo, например счёт: `{"_Account_": {"value": "KEY"}}`.
    #[serde(default)]
    attributes: serde_json::Map<String, Value>,
}

impl LogTime {
    fn send(
        self,
        client: &Client,
        token: &header::HeaderValue,
        user: &str,
    ) -> Result<Value, String> {
        let path = issue_path(&self.key)?;
        if self.seconds == 0 {
            return Err("Укажите отработанное время.".into());
        }
        let mut body = json!({
            "worker": user,
            "originTaskId": self.key,
            "started": self.date,
            "timeSpentSeconds": self.seconds,
            "comment": self.comment,
            "attributes": self.attributes,
        });
        if let Some(end) = &self.end_date {
            body["endDate"] = json!(end);
        }
        if let Some(remaining) = self.remaining {
            body["remainingEstimate"] = json!(remaining);
        }
        // Tempo хранит время в самой Jira, поэтому без него подойдёт и обычная запись.
        let plain = self.end_date.is_none() && self.attributes.is_empty();
        match client.post("tempo-timesheets/4/worklogs", token, body) {
            Err(error) if error == NOT_FOUND && plain => client.post(
                &format!("api/2/{path}/worklog"),
                token,
                json!({ "started": self.started, "timeSpentSeconds": self.seconds, "comment": self.comment }),
            ),
            result => result,
        }
        .map_err(|error| match error.as_str() {
            TIMED_OUT => "Jira не ответила вовремя. Время могло записаться, поэтому сначала проверьте табель.".into(),
            _ => error,
        })
    }
}

/// Чтение данных, которое идёт в отдельном потоке.
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum Report {
    Dashboards,
    Dashboard {
        dashboard: u64,
    },
    Filter {
        filter: u64,
    },
    Fields,
    Search {
        jql: String,
        fields: String,
        limit: usize,
    },
    /// Время пользователя и норма по дням из Tempo.
    Timesheet {
        from: String,
        to: String,
    },
    /// Последние периоды табеля со статусами, начиная с периода, в который попадает дата.
    Periods {
        date: String,
        count: u32,
    },
    /// Кого Tempo предлагает в утверждающие.
    Reviewers,
    FindUsers {
        name: String,
    },
    ApprovalLog {
        from: String,
        to: String,
    },
    /// Что ещё можно указать при списании времени на задачу.
    TimeOptions {
        key: String,
    },
}

impl Report {
    fn load(
        self,
        client: &Client,
        token: &header::HeaderValue,
        last: Option<String>,
        user: &str,
    ) -> Result<Value, String> {
        match self {
            Self::Dashboards => {
                let list = |filter: &[(&str, &str)]| {
                    let query = [&[("maxResults", "100")], filter].concat();
                    client.get::<Value>("dashboard", token, &query)
                };
                let mut found = list(&[("filter", "favourite")])?;
                if found["dashboards"].as_array().is_none_or(Vec::is_empty) {
                    found = list(&[])?;
                }
                let dashboards: Vec<_> = found["dashboards"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|item| json!({ "id": item["id"], "name": item["name"] }))
                    .collect();
                Ok(json!({ "dashboards": dashboards, "last": last }))
            }
            Self::Dashboard { dashboard } => client
                .get_api::<Value>(&format!("dashboards/1.0/{dashboard}"), token, &[])
                .map(|page| dashboard_page(&page)),
            Self::Filter { filter } => {
                let found: Value = client.get(&format!("filter/{filter}"), token, &[])?;
                Ok(json!({ "name": found["name"], "jql": found["jql"] }))
            }
            Self::Fields => client.get("field", token, &[]),
            Self::Search { jql, fields, limit } => {
                let mut issues: Vec<Value> = Vec::new();
                loop {
                    let start = issues.len().to_string();
                    let size = (limit - issues.len()).min(500).to_string();
                    let mut page: Value = client.get(
                        "search",
                        token,
                        &[
                            ("jql", &jql),
                            ("fields", &fields),
                            ("startAt", &start),
                            ("maxResults", &size),
                        ],
                    )?;
                    let total = page["total"].as_u64().unwrap_or_default() as usize;
                    let Value::Array(found) = page["issues"].take() else {
                        return Err("Jira вернула неожиданный ответ.".into());
                    };
                    let empty = found.is_empty();
                    issues.extend(found);
                    if empty || issues.len() >= total.min(limit) {
                        return Ok(json!({ "total": total, "issues": issues }));
                    }
                }
            }
            Self::Timesheet { from, to } => {
                let worklogs = client
                    .post(
                        "tempo-timesheets/4/worklogs/search",
                        token,
                        json!({ "from": from, "to": to, "worker": [user] }),
                    )
                    .map_err(|error| match error.as_str() {
                        NOT_FOUND => {
                            "На этом сервере Jira нет Tempo или его версия не подходит для табеля."
                                .into()
                        }
                        _ => error,
                    })?;
                // Без нормы табель тоже полезен, поэтому её отсутствие не ошибка.
                let schedule = client
                    .get_api::<Value>(
                        "tempo-core/1/user/schedule",
                        token,
                        &[("from", &from), ("to", &to)],
                    )
                    .ok();
                Ok(json!({ "worklogs": worklogs, "schedule": schedule }))
            }
            Self::Periods { date, count } => client.get_api(
                "tempo-timesheets/4/timesheet-approval/approval-statuses",
                token,
                &[
                    ("userKey", user),
                    ("periodStartDate", &date),
                    ("numberOfPeriods", &count.to_string()),
                ],
            ),
            Self::Reviewers => {
                client.get_api(&approval_path(user, "suggestedreviewers")?, token, &[])
            }
            Self::FindUsers { name } => client.get(
                "user/search",
                token,
                &[("username", &name), ("maxResults", "20")],
            ),
            Self::ApprovalLog { from, to } => client.get_api(
                &approval_path(user, "log")?,
                token,
                &[("from", &from), ("to", &to)],
            ),
            Self::TimeOptions { key } => {
                let issue: Value = client.get(
                    &issue_path(&key)?,
                    token,
                    &[("fields", "summary,project,timetracking")],
                )?;
                let fields = &issue["fields"];
                let list = |path: &str| {
                    client
                        .get_api::<Value>(path, token, &[])
                        .ok()
                        .filter(Value::is_array)
                        .unwrap_or_else(|| json!([]))
                };
                let attributes = list("tempo-core/1/work-attribute");
                let account = attributes
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|item| item["type"]["value"] == "ACCOUNT");
                let accounts = match fields["project"]["id"].as_str() {
                    Some(id) if account => list(&format!("tempo-accounts/1/account/project/{id}")),
                    _ => json!([]),
                };
                Ok(json!({
                    "key": issue["key"],
                    "summary": fields["summary"],
                    "remaining": fields["timetracking"]["remainingEstimateSeconds"],
                    "attributes": attributes,
                    "accounts": accounts,
                }))
            }
        }
    }
}

fn approval_path(user: &str, page: &str) -> Result<String, String> {
    let plain = |c: char| c.is_alphanumeric() || "-_.@".contains(c);
    if user.is_empty() || !user.chars().all(plain) {
        return Err("Не удалось определить ключ пользователя Jira.".into());
    }
    Ok(format!(
        "tempo-timesheets/4/timesheet-approval/user/{user}/{page}"
    ))
}

/// Оставляет от ответа Jira то, что нужно для показа: место, вид и настройки гаджетов.
fn dashboard_page(page: &Value) -> Value {
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    let gadgets: Vec<_> = page["gadgets"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|gadget| {
            let prefs: serde_json::Map<_, _> = gadget["userPrefs"]["fields"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|field| (text(&field["name"]), json!(text(&field["value"]))))
                .collect();
            json!({
                "title": text(&gadget["title"]),
                "column": gadget["column"].as_u64().unwrap_or_default(),
                "module": text(&gadget["amdModule"]),
                "spec": text(&gadget["gadgetSpecUrl"]),
                "error": text(&gadget["errorMessage"]),
                "prefs": prefs,
            })
        })
        .collect();
    json!({ "layout": text(&page["layout"]), "gadgets": gadgets })
}

#[derive(Serialize)]
pub struct Reply {
    id: u32,
    data: Option<Value>,
    error: Option<String>,
}

#[derive(Clone)]
pub struct Client {
    http: blocking::Client,
    /// Адрес Jira с косой чертой на конце.
    base: String,
}

impl Client {
    pub fn new() -> Result<Self, reqwest::Error> {
        blocking::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(20))
            .user_agent(concat!("DeonixDesk/", env!("CARGO_PKG_VERSION")))
            .build()
            .map(|http| Self {
                http,
                base: String::new(),
            })
    }

    fn at(&self, base: &str) -> Self {
        Self {
            http: self.http.clone(),
            base: base.into(),
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}rest/{path}", self.base)
    }

    pub(crate) fn get<T: DeserializeOwned>(
        &self,
        path: &str,
        token: &header::HeaderValue,
        query: &[(&str, &str)],
    ) -> Result<T, String> {
        self.get_api(&format!("api/2/{path}"), token, query)
    }

    fn get_api<T: DeserializeOwned>(
        &self,
        path: &str,
        token: &header::HeaderValue,
        query: &[(&str, &str)],
    ) -> Result<T, String> {
        self.send(self.http.get(self.url(path)).query(query), token)?
            .json()
            .map_err(|_| "Jira вернула неожиданный ответ.".into())
    }

    fn write(
        &self,
        method: reqwest::Method,
        path: &str,
        token: &header::HeaderValue,
        body: Value,
    ) -> Result<Value, String> {
        self.write_api(method, &format!("api/2/{path}"), token, body)
    }

    fn post(&self, path: &str, token: &header::HeaderValue, body: Value) -> Result<Value, String> {
        self.write_api(reqwest::Method::POST, path, token, body)
    }

    fn write_api(
        &self,
        method: reqwest::Method,
        path: &str,
        token: &header::HeaderValue,
        body: Value,
    ) -> Result<Value, String> {
        let response = self.send(self.http.request(method, self.url(path)).json(&body), token)?;
        if response.status().as_u16() == 204 || response.content_length() == Some(0) {
            return Ok(Value::Null);
        }
        let message =
            "Jira приняла запрос, но вернула неожиданный ответ. Обновите данные перед повтором.";
        let body = response.bytes().map_err(|_| message)?;
        if body.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&body).map_err(|_| message.into())
    }

    fn send(
        &self,
        request: blocking::RequestBuilder,
        token: &header::HeaderValue,
    ) -> Result<blocking::Response, String> {
        let response = request
            .header(header::AUTHORIZATION, token.clone())
            .header(header::ACCEPT, "application/json")
            .send()
            .map_err(|error| {
                if error.is_timeout() {
                    TIMED_OUT
                } else {
                    "Не удалось подключиться к Jira. Проверьте сеть, VPN и сертификат сервера."
                }
            })?;
        match response.status().as_u16() {
            200..=299 => Ok(response),
            401 => Err("Jira не приняла токен. Проверьте, что PAT действителен.".into()),
            300..=399 => Err(
                "Сервер перенаправил запрос. Проверьте адрес Jira и что токен действителен.".into(),
            ),
            403 => Err("Jira отказала в доступе. Проверьте права учётной записи.".into()),
            404 => Err(NOT_FOUND.into()),
            400 | 409 | 422 => {
                let code = response.status();
                let details = response
                    .json::<Value>()
                    .ok()
                    .map(|value| {
                        let mut messages = Vec::new();
                        if let Some(errors) = value.get("errorMessages").and_then(Value::as_array) {
                            messages
                                .extend(errors.iter().filter_map(Value::as_str).map(str::to_owned));
                        }
                        if let Some(errors) = value.get("errors").and_then(Value::as_object) {
                            messages.extend(errors.iter().filter_map(|(key, value)| {
                                Some(format!("{key}: {}", value.as_str()?))
                            }));
                        }
                        // Tempo присылает одну строку.
                        if messages.is_empty() {
                            messages.extend(value["message"].as_str().map(str::to_owned));
                        }
                        messages.join(" • ")
                    })
                    .unwrap_or_default();
                Err(format!("Jira отклонила запрос ({code}). {details}"))
            }
            429 => Err("Jira ограничила частоту запросов. Повторите позже.".into()),
            code => Err(format!("Ошибка Jira (HTTP {code}).")),
        }
    }

    fn attachment_bytes(
        &self,
        item: &Attachment,
        token: &header::HeaderValue,
        limit: usize,
    ) -> Result<Vec<u8>, String> {
        if item.size > limit as u64 {
            return Err(format!(
                "Размер файла превышает {} МиБ.",
                limit / (1024 * 1024)
            ));
        }
        let url = Url::parse(&item.content).map_err(|_| "Jira вернула неверный адрес файла.")?;
        let base = Url::parse(&self.base).map_err(|_| "Неверный адрес Jira.")?;
        let prefix = format!("{}secure/attachment/{}/", base.path(), item.id);
        if url.origin() != base.origin()
            || !url.username().is_empty()
            || url.password().is_some()
            || !url.path().starts_with(&prefix)
        {
            return Err("Адрес файла не соответствует адресу вложения Jira.".into());
        }
        let mut bytes = Vec::new();
        self.send(self.http.get(url), token)?
            .take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Не удалось скачать файл.")?;
        if bytes.len() > limit {
            return Err("Размер файла превышает допустимый предел.".into());
        }
        Ok(bytes)
    }
}

#[derive(Default)]
struct AttachmentCache {
    generation: u64,
    files: Vec<(Attachment, Vec<u8>)>,
}

struct AttachmentJob {
    client: Client,
    generation: u64,
    token: header::HeaderValue,
    files: Vec<Attachment>,
}

struct Prefetch {
    cache: Arc<Mutex<AttachmentCache>>,
    send: mpsc::Sender<AttachmentJob>,
}

impl Prefetch {
    fn new() -> Self {
        let cache = Arc::new(Mutex::new(AttachmentCache::default()));
        let worker_cache = Arc::clone(&cache);
        let (send, receive) = mpsc::channel::<AttachmentJob>();
        thread::spawn(move || {
            while let Ok(first) = receive.recv() {
                let job = receive.try_iter().last().unwrap_or(first);
                let mut remaining = PREFETCH_TOTAL;
                for item in job.files.into_iter().take(8) {
                    if worker_cache.lock().unwrap().generation != job.generation {
                        break;
                    }
                    let limit = PREFETCH_FILE.min(remaining);
                    if item.size > limit as u64 || remaining == 0 {
                        continue;
                    }
                    if let Ok(bytes) = job.client.attachment_bytes(&item, &job.token, limit) {
                        let mut cache = worker_cache.lock().unwrap();
                        if cache.generation != job.generation {
                            break;
                        }
                        remaining -= bytes.len();
                        cache.files.push((item, bytes));
                    }
                }
            }
        });
        Self { cache, send }
    }

    fn clear(&self) -> u64 {
        let mut cache = self.cache.lock().unwrap();
        cache.generation += 1;
        cache.files.clear();
        cache.generation
    }

    fn queue(
        &self,
        client: &Client,
        generation: u64,
        token: &header::HeaderValue,
        files: &[Attachment],
    ) {
        if !files.is_empty() {
            let _ = self.send.send(AttachmentJob {
                client: client.clone(),
                generation,
                token: token.clone(),
                files: files.to_vec(),
            });
        }
    }

    fn get(&self, id: u64) -> Option<(Attachment, Vec<u8>)> {
        let id = id.to_string();
        self.cache
            .lock()
            .unwrap()
            .files
            .iter()
            .find(|(item, _)| item.id == id)
            .cloned()
    }
}

pub struct Session {
    client: Client,
    store: Store,
    token: Option<header::HeaderValue>,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    opened_files: Vec<tempfile::TempDir>,
    prefetch: Prefetch,
    account: String,
    /// Ключ пользователя: Tempo различает людей по нему, а не по логину.
    user_key: String,
    notify: Option<Notifier>,
    watcher: Option<Watcher>,
}

impl Session {
    pub fn new(client: Client, store: Store, notify: Option<Notifier>) -> Self {
        let prefetch = Prefetch::new();
        Self {
            client,
            store,
            token: None,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            opened_files: Vec::new(),
            prefetch,
            account: String::new(),
            user_key: String::new(),
            notify,
            watcher: None,
        }
    }

    fn update_watcher(&mut self) {
        self.watcher = match (&self.token, &self.notify) {
            (Some(token), Some(notify)) if self.store.notifications() => Some(Watcher::start(
                self.client.clone(),
                token.clone(),
                self.account.clone(),
                notify.clone(),
            )),
            _ => None,
        };
    }

    fn notifications(&self) -> Value {
        json!({ "available": self.notify.is_some(), "enabled": self.store.notifications() })
    }

    fn servers(&self) -> Value {
        let servers: Vec<_> = self
            .store
            .servers()
            .iter()
            .map(|url| json!({ "url": url, "tokenSaved": self.store.has_token(url) }))
            .collect();
        json!({ "servers": servers, "canRemember": CAN_SAVE_TOKENS })
    }

    /// Запросы рабочего стола идут в отдельных потоках, чтобы не задерживать остальные.
    pub fn handle(&mut self, request: Request, reply: impl FnOnce(Reply) + Send + 'static) {
        let id = request.id;
        let finish = move |result: Result<Value, String>| {
            let (data, error) = match result {
                Ok(data) => (Some(data), None),
                Err(error) => (None, Some(error)),
            };
            reply(Reply { id, data, error });
        };
        match (request.action, &self.token) {
            (Action::Report(report), Some(token)) => {
                let client = self.client.clone();
                let token = token.clone();
                let last = self.store.last_dashboard(&client.base).map(str::to_owned);
                let user = self.user_key.clone();
                thread::spawn(move || finish(report.load(&client, &token, last, &user)));
            }
            (action, _) => finish(self.execute(action)),
        }
    }

    fn execute(&mut self, action: Action) -> Result<Value, String> {
        let action = match action {
            Action::Servers => return Ok(self.servers()),
            Action::ForgetServer { server } => {
                self.store.forget_server(&normalize_server(&server)?)?;
                return Ok(self.servers());
            }
            Action::OpenTokenPage { server } => {
                let page = token_page(&normalize_server(&server)?);
                #[cfg(any(target_os = "android", target_os = "ios"))]
                return Err(format!("Откройте в браузере {page}"));
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                return open::that_detached(&page)
                    .map(|()| Value::Null)
                    .map_err(|_| format!("Не удалось открыть браузер. Адрес страницы: {page}"));
            }
            Action::Connect {
                server,
                token,
                remember,
            } => {
                let server = normalize_server(&server)?;
                let token = match token.trim() {
                    "" => self.store.token(&server).unwrap_or_default(),
                    typed => typed.to_owned(),
                };
                if token.is_empty()
                    || token.len() > 4096
                    || !token.bytes().all(|b| b.is_ascii_graphic())
                {
                    return Err("Введите действительный персональный токен Jira.".into());
                }
                let mut header = header::HeaderValue::from_str(&format!("Bearer {token}"))
                    .map_err(|_| "Недопустимые символы в токене.")?;
                header.set_sensitive(true);
                let client = self.client.at(&server);
                let account: Account = client.get("myself", &header, &[])?;
                self.client = client;
                self.token = Some(header);
                self.user_key = account.key.or(account.name.clone()).unwrap_or_default();
                self.account = account.name.unwrap_or_default();
                self.update_watcher();
                let saved = self.store.remember_server(&server).and_then(|()| {
                    self.store
                        .set_token(&server, remember.then_some(token.as_str()))
                });
                return Ok(json!({
                    "displayName": account.display_name,
                    "server": server,
                    "warning": saved.err(),
                }));
            }
            Action::Notifications => return Ok(self.notifications()),
            Action::SetNotifications { enabled } => {
                let saved = self.store.set_notifications(enabled);
                self.update_watcher();
                saved?;
                return Ok(self.notifications());
            }
            Action::Appearance => return Ok(json!(self.store.appearance())),
            Action::SetAppearance { appearance } => {
                self.store.set_appearance(appearance)?;
                return Ok(Value::Null);
            }
            Action::TestNotification => {
                let notify = self
                    .notify
                    .as_ref()
                    .ok_or("Уведомления доступны только в Windows.")?;
                notify(Notice {
                    key: None,
                    title: "Deonix Desk".into(),
                    lines: vec!["Уведомления работают.".into()],
                })?;
                return Ok(Value::Null);
            }
            Action::RememberDashboard { dashboard } => {
                self.store
                    .set_last_dashboard(&self.client.base, dashboard)?;
                return Ok(Value::Null);
            }
            Action::Home => return Ok(json!(self.store.home(&self.client.base))),
            Action::SetHome { gadgets } => {
                if gadgets.len() > MAX_HOME_GADGETS {
                    return Err(format!(
                        "На главной помещается не больше {MAX_HOME_GADGETS} гаджетов."
                    ));
                }
                self.store.set_home(&self.client.base, gadgets)?;
                return Ok(Value::Null);
            }
            Action::Report(_) => return Err("Сначала подключитесь к Jira.".into()),
            Action::FavoriteBoards => {
                return Ok(json!(self.store.favorite_boards(&self.client.base)));
            }
            Action::SetFavoriteBoard { board, favorite } => {
                self.store
                    .set_favorite(&self.client.base, board, favorite)?;
                return Ok(json!(self.store.favorite_boards(&self.client.base)));
            }
            Action::Disconnect => {
                self.token = None;
                self.update_watcher();
                self.prefetch.clear();
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                self.opened_files.clear();
                return Ok(Value::Null);
            }
            action => action,
        };
        let token = self.token.as_ref().ok_or("Сначала подключитесь к Jira.")?;
        match action {
            Action::List { start, jql } => {
                let page: Page = self.client.get(
                    "search",
                    token,
                    &[
                        (
                            "jql",
                            jql.as_deref()
                                .filter(|value| !value.trim().is_empty())
                                .unwrap_or(
                                    "assignee = currentUser() AND statusCategory != 3 ORDER BY updated DESC, key DESC",
                                ),
                        ),
                        ("fields", FIELDS),
                        ("startAt", &start.to_string()),
                        ("maxResults", &PAGE_SIZE.to_string()),
                    ],
                )?;
                Ok(json!(page))
            }
            Action::Issue { key } => {
                let generation = self.prefetch.clear();
                let issue: Issue = self.client.get(
                    &issue_path(&key)?,
                    token,
                    &[(
                        "fields",
                        "summary,status,priority,updated,description,assignee,reporter,issuetype,attachment,issuelinks",
                    )],
                )?;
                self.prefetch.queue(
                    &self.client,
                    generation,
                    token,
                    issue.fields.attachment.as_deref().unwrap_or_default(),
                );
                Ok(json!(issue))
            }
            Action::Permissions { key } => {
                issue_path(&key)?;
                self.client.get("mypermissions", token, &[
                    ("issueKey", &key),
                    ("permissions", "BROWSE_PROJECTS,CREATE_ISSUES,EDIT_ISSUES,TRANSITION_ISSUES,ASSIGN_ISSUES,ADD_COMMENTS,CREATE_ATTACHMENTS,WORK_ON_ISSUES,DELETE_ISSUES,LINK_ISSUES"),
                ])
            }
            Action::EditFields { key } => {
                self.client
                    .get(&format!("{}/editmeta", issue_path(&key)?), token, &[])
            }
            Action::EditableValues { key, fields } => {
                self.client
                    .get(&issue_path(&key)?, token, &[("fields", &fields.join(","))])
            }
            Action::Edit { key, fields } => self.client.write(
                reqwest::Method::PUT,
                &issue_path(&key)?,
                token,
                json!({ "fields": fields }),
            ),
            Action::Transitions { key } => self.client.get(
                &format!("{}/transitions", issue_path(&key)?),
                token,
                &[("expand", "transitions.fields")],
            ),
            Action::Transition {
                key,
                transition,
                fields,
            } => self.client.write(
                reqwest::Method::POST,
                &format!("{}/transitions", issue_path(&key)?),
                token,
                json!({ "transition": { "id": transition.to_string() }, "fields": fields }),
            ),
            Action::Comments { key, start } => self.client.get(
                &format!("{}/comment", issue_path(&key)?),
                token,
                &[
                    ("maxResults", "20"),
                    ("startAt", &start.to_string()),
                    ("orderBy", "-created"),
                ],
            ),
            Action::AddComment { key, body } => self.client.write(
                reqwest::Method::POST,
                &format!("{}/comment", issue_path(&key)?),
                token,
                json!({ "body": body }),
            ),
            Action::Assign { key, name } => self.client.write(
                reqwest::Method::PUT,
                &format!("{}/assignee", issue_path(&key)?),
                token,
                json!({ "name": name }),
            ),
            Action::Assignable { key, name } => {
                issue_path(&key)?;
                self.client.get(
                    "user/assignable/search",
                    token,
                    &[
                        ("issueKey", &key),
                        ("username", &name),
                        ("maxResults", "30"),
                    ],
                )
            }
            Action::Projects => self.client.get("project", token, &[]),
            Action::CreateTypes { project } => {
                let path = format!("issue/createmeta/{project}/issuetypes");
                match self.client.get(&path, token, &[("maxResults", "100")]) {
                    Ok(data) => Ok(data),
                    Err(error) if error == NOT_FOUND => {
                        let meta: Value = self.client.get(
                            "issue/createmeta",
                            token,
                            &[("projectIds", &project.to_string())],
                        )?;
                        Ok(json!({ "issueTypes": meta["projects"][0]["issuetypes"] }))
                    }
                    Err(error) => Err(error),
                }
            }
            Action::CreateFields {
                project,
                issue_type,
            } => {
                let path = format!("issue/createmeta/{project}/issuetypes/{issue_type}");
                match self.client.get(&path, token, &[("maxResults", "200")]) {
                    Ok(data) => Ok(data),
                    Err(error) if error == NOT_FOUND => {
                        let meta: Value = self.client.get(
                            "issue/createmeta",
                            token,
                            &[
                                ("projectIds", &project.to_string()),
                                ("issuetypeIds", &issue_type.to_string()),
                                ("expand", "projects.issuetypes.fields"),
                            ],
                        )?;
                        let fields = meta["projects"][0]["issuetypes"][0]["fields"]
                            .as_object()
                            .ok_or("Jira не вернула поля создания для этого проекта и типа.")?;
                        Ok(json!({ "fields": fields }))
                    }
                    Err(error) => Err(error),
                }
            }
            Action::Create {
                project,
                issue_type,
                mut fields,
            } => {
                fields.insert("project".into(), json!({ "id": project.to_string() }));
                fields.insert("issuetype".into(), json!({ "id": issue_type.to_string() }));
                self.client.write(
                    reqwest::Method::POST,
                    "issue",
                    token,
                    json!({ "fields": fields }),
                )
            }
            Action::Boards { start, name } => {
                let start = start.to_string();
                let mut query = vec![("startAt", start.as_str()), ("maxResults", "50")];
                if !name.trim().is_empty() {
                    query.push(("name", name.trim()));
                }
                self.client.get_api("agile/1.0/board", token, &query)
            }
            Action::ApiAccess => {
                let resources: [(&str, &str, &[(&str, &str)]); 5] = [
                    ("Профиль", "api/2/myself", &[]),
                    ("Проекты", "api/2/project", &[]),
                    ("Доски", "agile/1.0/board", &[("maxResults", "1")]),
                    (
                        "Сервисные проекты",
                        "servicedeskapi/servicedesk",
                        &[("limit", "1")],
                    ),
                    ("Настройки вложений", "api/2/attachment/meta", &[]),
                ];
                let checks: Vec<_> = resources
                    .into_iter()
                    .map(|(label, path, query)| {
                        let result = self.client.get_api::<Value>(path, token, query);
                        let enabled = (path == "api/2/attachment/meta")
                            .then(|| {
                                result
                                    .as_ref()
                                    .ok()
                                    .and_then(|value| value["enabled"].as_bool())
                            })
                            .flatten();
                        json!({ "label": label, "error": result.err(), "enabled": enabled })
                    })
                    .collect();
                Ok(json!(checks))
            }
            Action::Statuses => {
                let statuses: Vec<StatusOption> = self.client.get("status", token, &[])?;
                Ok(json!(statuses))
            }
            Action::BoardIssues { board, start, jql } => {
                let mut query = vec![
                    ("startAt", start.to_string()),
                    ("maxResults", "30".into()),
                    ("fields", FIELDS.into()),
                ];
                if let Some(jql) = jql.filter(|query| !query.is_empty()) {
                    query.push(("jql", jql));
                }
                let query: Vec<_> = query
                    .iter()
                    .map(|(key, value)| (*key, value.as_str()))
                    .collect();
                let page: Page = self.client.get_api(
                    &format!("agile/1.0/board/{board}/issue"),
                    token,
                    &query,
                )?;
                Ok(json!(page))
            }
            Action::SubmitPeriod {
                date,
                reviewer,
                comment,
            } => self
                .client
                .post(
                    "tempo-timesheets/4/timesheet-approval",
                    token,
                    json!({
                        "user": { "key": self.user_key },
                        "period": { "dateFrom": date },
                        "action": { "name": "submit", "comment": comment, "reviewer": { "key": reviewer } },
                    }),
                )
                .map_err(|error| match error.as_str() {
                    TIMED_OUT => "Jira не ответила вовремя. Табель мог отправиться, поэтому сначала проверьте его статус.".into(),
                    _ => error,
                }),
            Action::LogTime(entry) => entry.send(&self.client, token, &self.user_key),
            Action::Upload {
                key,
                filename,
                encoded,
            } => {
                let path = issue_path(&key)?;
                if filename.is_empty()
                    || filename.len() > 1024
                    || filename
                        .chars()
                        .any(|c| c.is_control() || c == '/' || c == '\\')
                    || encoded.len() > MAX_ATTACHMENT.div_ceil(3) * 4
                {
                    return Err("Недопустимое имя файла или размер больше 8 МиБ.".into());
                }
                let bytes = STANDARD
                    .decode(encoded)
                    .map_err(|_| "Не удалось прочитать файл.")?;
                if bytes.len() > MAX_ATTACHMENT {
                    return Err("Размер файла больше 8 МиБ.".into());
                }
                let part = blocking::multipart::Part::bytes(bytes).file_name(filename);
                let form = blocking::multipart::Form::new().part("file", part);
                let request = self
                    .client
                    .http
                    .post(self.client.url(&format!("api/2/{path}/attachments")))
                    .timeout(UPLOAD_TIMEOUT)
                    .header("X-Atlassian-Token", "no-check")
                    .multipart(form);
                self.client.send(request, token)?;
                Ok(Value::Null)
            }
            Action::Download { attachment } | Action::OpenAttachment { attachment } => {
                let open_file = matches!(action, Action::OpenAttachment { .. });
                let (item, bytes) = match self.prefetch.get(attachment) {
                    Some(file) => file,
                    None => {
                        let item: Attachment =
                            self.client
                                .get(&format!("attachment/{attachment}"), token, &[])?;
                        if open_file && viewable_extension(&item.filename).is_none() {
                            return Err("Для этого типа файла используйте скачивание.".into());
                        }
                        let bytes = self.client.attachment_bytes(&item, token, MAX_ATTACHMENT)?;
                        (item, bytes)
                    }
                };
                if open_file {
                    #[cfg(any(target_os = "android", target_os = "ios"))]
                    return Err("На телефоне используйте просмотр в приложении.".into());
                    #[cfg(not(any(target_os = "android", target_os = "ios")))]
                    {
                        let extension = viewable_extension(&item.filename)
                            .ok_or("Для этого типа файла используйте скачивание.")?;
                        let folder = tempfile::Builder::new()
                            .prefix("deonix-desk-")
                            .tempdir()
                            .map_err(|_| "Не удалось подготовить временную папку.")?;
                        let file = folder.path().join(format!("attachment.{extension}"));
                        std::fs::write(&file, bytes)
                            .map_err(|_| "Не удалось сохранить временную копию.")?;
                        open::that_detached(&file)
                            .map_err(|_| "Не удалось запустить программу для этого типа файла.")?;
                        self.opened_files.push(folder);
                        return Ok(Value::Null);
                    }
                }
                Ok(json!({ "encoded": STANDARD.encode(bytes), "filename": item.filename }))
            }
            Action::LinkTypes => self.client.get("issueLinkType", token, &[]),
            Action::CreateLink {
                key,
                other,
                link_type,
                reverse,
            } => {
                issue_path(&key)?;
                issue_path(&other)?;
                if key.eq_ignore_ascii_case(&other) {
                    return Err("Нельзя связать задачу с самой собой.".into());
                }
                let (outward, inward) = if reverse { (other, key) } else { (key, other) };
                self.client.write(
                    reqwest::Method::POST,
                    "issueLink",
                    token,
                    json!({
                        "type": { "id": link_type.to_string() },
                        "outwardIssue": { "key": outward },
                        "inwardIssue": { "key": inward }
                    }),
                )
            }
            _ => unreachable!(),
        }
    }
}

const MAX_HOME_GADGETS: usize = 8;

fn token_page(base: &str) -> String {
    format!("{base}secure/ViewProfile.jspa?selectedTab=com.atlassian.pats.pats-plugin:jira-user-personal-access-tokens")
}

/// Приводит введённый адрес к виду `https://узел/путь/`.
/// Можно вставить и ссылку на страницу Jira: всё после корня отбрасывается.
fn normalize_server(input: &str) -> Result<String, String> {
    let input = input.trim();
    let text = if input.contains("://") {
        input.to_owned()
    } else {
        format!("https://{input}")
    };
    let wrong = "Введите адрес Jira, например jira.example.com.";
    let mut url = Url::parse(&text).map_err(|_| wrong)?;
    let host = url.host_str().ok_or(wrong)?.to_owned();
    let local = matches!(host.as_str(), "localhost" | "127.0.0.1");
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        return Err("Адрес должен начинаться с https://, иначе токен уйдёт без шифрования.".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Уберите из адреса имя пользователя и пароль.".into());
    }
    if host.ends_with(".atlassian.net") {
        return Err("Jira Cloud пока не поддерживается, нужен адрес собственного сервера.".into());
    }
    let root: Vec<&str> = url
        .path()
        .split('/')
        .filter(|part| !part.is_empty())
        .take_while(|part| {
            ![
                "secure",
                "browse",
                "projects",
                "issues",
                "rest",
                "plugins",
                "servicedesk",
                "login.jsp",
            ]
            .contains(part)
        })
        .collect();
    let path = match root.as_slice() {
        [] => "/".to_owned(),
        parts => format!("/{}/", parts.join("/")),
    };
    url.set_path(&path);
    url.set_query(None);
    url.set_fragment(None);
    Ok(url.into())
}

fn viewable_extension(filename: &str) -> Option<String> {
    let extension = std::path::Path::new(filename)
        .extension()?
        .to_str()?
        .to_ascii_lowercase();
    match extension.as_str() {
        "pdf" | "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp" | "tif" | "tiff" | "csv"
        | "rtf" | "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "txt" | "log" | "md" => {
            Some(extension)
        }
        _ => None,
    }
}

fn issue_path(key: &str) -> Result<String, String> {
    if valid_key(key) {
        Ok(format!("issue/{key}"))
    } else {
        Err("Некорректный ключ задачи.".into())
    }
}

fn valid_key(key: &str) -> bool {
    let Some((project, number)) = key.split_once('-') else {
        return false;
    };
    key.len() <= 128
        && project.starts_with(|c: char| c.is_ascii_alphabetic())
        && project
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && !number.is_empty()
        && number.bytes().all(|b| b.is_ascii_digit())
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    key: Option<String>,
    name: Option<String>,
    display_name: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    start_at: u64,
    max_results: u64,
    total: u64,
    issues: Vec<Issue>,
}

#[derive(Serialize, Deserialize)]
struct Issue {
    key: String,
    fields: Fields,
}

#[derive(Serialize, Deserialize)]
struct Fields {
    summary: String,
    status: Option<Status>,
    priority: Option<Named>,
    updated: Option<String>,
    description: Option<String>,
    assignee: Option<Person>,
    reporter: Option<Person>,
    issuetype: Option<Named>,
    attachment: Option<Vec<Attachment>>,
    issuelinks: Option<Vec<Value>>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Attachment {
    id: String,
    filename: String,
    size: u64,
    #[serde(skip_serializing)]
    content: String,
}

#[derive(Serialize, Deserialize)]
struct Named {
    name: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    name: String,
    status_category: Option<StatusCategory>,
}

#[derive(Serialize, Deserialize)]
struct StatusCategory {
    key: String,
}

#[derive(Serialize, Deserialize)]
struct StatusOption {
    id: String,
    name: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Person {
    display_name: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_viewable_attachment_types_are_opened() {
        assert_eq!(viewable_extension("example.PDF").as_deref(), Some("pdf"));
        for filename in [
            "example.pdf.exe",
            "script.bat",
            "shortcut.url",
            "image.svg",
            "document.docm",
        ] {
            assert_eq!(viewable_extension(filename), None);
        }
    }

    #[test]
    fn token_page_keeps_the_path_of_jira() {
        let page = token_page(&normalize_server("example.com/jira/secure/Dashboard.jspa").unwrap());
        assert!(page.starts_with("https://example.com/jira/secure/ViewProfile.jspa?selectedTab="));
    }

    #[test]
    fn server_addresses_are_normalized() {
        for (input, expected) in [
            ("jira.example.com", "https://jira.example.com/"),
            (
                " https://JIRA.example.com:8443 ",
                "https://jira.example.com:8443/",
            ),
            ("https://example.com/jira", "https://example.com/jira/"),
            (
                "https://example.com/jira/browse/DX-1?a=b#c",
                "https://example.com/jira/",
            ),
            (
                "jira.example.com/secure/Dashboard.jspa",
                "https://jira.example.com/",
            ),
            ("http://127.0.0.1:80", "http://127.0.0.1/"),
        ] {
            assert_eq!(normalize_server(input).as_deref(), Ok(expected), "{input}");
        }
        for input in [
            "",
            "http://jira.example.com",
            "https://user:pass@example.com",
            "file:///etc/passwd",
            "https://team.atlassian.net",
        ] {
            assert!(normalize_server(input).is_err(), "{input}");
        }
    }

    #[test]
    fn connection_uses_the_chosen_address() {
        use std::{io::Write, net::TcpListener};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}/jira/", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            [
                r#"{"displayName":"Test"}"#,
                r#"{"startAt":0,"maxResults":20,"total":0,"comments":[]}"#,
            ]
            .map(|body| {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut buffer = [0; 1024];
                while !request.windows(4).any(|end| end == b"\r\n\r\n") {
                    let size = stream.read(&mut buffer).unwrap();
                    request.extend_from_slice(&buffer[..size]);
                }
                let length = body.len();
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}"
                )
                .unwrap();
                String::from_utf8(request).unwrap().to_lowercase()
            })
        });
        let dir = tempfile::tempdir().unwrap();
        let open = || {
            Session::new(
                Client::new().unwrap(),
                Store::new(Some(dir.path().into())),
                None,
            )
        };
        let mut session = open();
        let connected = session
            .execute(Action::Connect {
                server: address.clone(),
                token: "fixture".into(),
                remember: CAN_SAVE_TOKENS,
            })
            .unwrap();
        assert_eq!(connected["warning"], Value::Null);
        session
            .execute(Action::Comments {
                key: "DX-1".into(),
                start: 0,
            })
            .unwrap();
        let [profile, comments] = server.join().unwrap();
        assert!(profile.starts_with("get /jira/rest/api/2/myself "));
        assert!(profile.contains("authorization: bearer fixture"));
        assert!(comments.starts_with("get /jira/rest/api/2/issue/dx-1/comment?"));
        let known = open().servers();
        assert_eq!(known["servers"][0]["url"], address);
        assert_eq!(known["servers"][0]["tokenSaved"], CAN_SAVE_TOKENS);
        assert!(!known.to_string().contains("fixture"));
    }

    /// Отвечает заготовленными ответами и возвращает полученные запросы.
    fn serve(
        replies: Vec<(u16, &'static str)>,
    ) -> (Client, header::HeaderValue, thread::JoinHandle<Vec<String>>) {
        use std::{io::Write, net::TcpListener};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let client = Client::new()
            .unwrap()
            .at(&format!("http://{}/", listener.local_addr().unwrap()));
        let server = thread::spawn(move || {
            let answer = |(code, body): (u16, &str)| {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = String::new();
                let mut buffer = [0; 4096];
                loop {
                    let size = stream.read(&mut buffer).unwrap();
                    request.push_str(&String::from_utf8_lossy(&buffer[..size]));
                    let Some((head, body)) = request.split_once("\r\n\r\n") else {
                        continue;
                    };
                    let length = head
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length: "))
                        .map_or(0, |value| value.parse().unwrap());
                    if body.len() >= length {
                        break;
                    }
                }
                let length = body.len();
                write!(stream, "HTTP/1.1 {code} X\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}").unwrap();
                request
            };
            replies.into_iter().map(answer).collect()
        });
        (client, header::HeaderValue::from_static("Bearer x"), server)
    }

    fn body(request: &str) -> Value {
        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap()
    }

    fn entry(more: Value) -> LogTime {
        let mut entry = json!({ "id": 1, "action": "log_time", "key": "DX-1", "date": "2026-12-25",
            "started": "2026-12-25T04:00:00.000+0000", "seconds": 5400, "comment": "Работа" });
        entry
            .as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        match serde_json::from_value::<Request>(entry).unwrap().action {
            Action::LogTime(entry) => entry,
            _ => panic!("не запись времени"),
        }
    }

    #[test]
    fn time_goes_to_tempo() {
        let (client, token, server) = serve(vec![(200, "[{}]")]);
        let more = json!({ "end_date": "2026-12-26", "remaining": 0, "attributes": { "_Account_": { "value": "A" } } });
        entry(more).send(&client, &token, "JIRAUSER1").unwrap();
        let requests = server.join().unwrap();
        assert!(requests[0].starts_with("POST /rest/tempo-timesheets/4/worklogs "));
        assert_eq!(
            body(&requests[0]),
            json!({
                "worker": "JIRAUSER1", "originTaskId": "DX-1", "started": "2026-12-25", "endDate": "2026-12-26",
                "timeSpentSeconds": 5400, "comment": "Работа", "remainingEstimate": 0,
                "attributes": { "_Account_": { "value": "A" } },
            })
        );
    }

    #[test]
    fn time_goes_to_jira_only_when_tempo_is_missing() {
        let (client, token, server) = serve(vec![(404, ""), (201, "{}")]);
        entry(json!({})).send(&client, &token, "u").unwrap();
        let requests = server.join().unwrap();
        assert!(requests[1].starts_with("POST /rest/api/2/issue/DX-1/worklog "));
        assert_eq!(
            body(&requests[1])["started"],
            "2026-12-25T04:00:00.000+0000"
        );

        let (client, token, server) = serve(vec![(400, r#"{"message":"Период закрыт"}"#)]);
        let error = entry(json!({})).send(&client, &token, "u").unwrap_err();
        assert!(error.contains("Период закрыт"), "{error}");
        assert_eq!(server.join().unwrap().len(), 1);
    }

    #[test]
    fn period_is_submitted_to_the_chosen_reviewer() {
        let (client, token, server) = serve(vec![(200, "{}")]);
        let mut session = Session::new(client, Store::new(None), None);
        session.token = Some(token);
        session.user_key = "JIRAUSER1".into();
        let request = json!({ "id": 1, "action": "submit_period", "date": "2026-12-21", "reviewer": "boss", "comment": "" });
        session
            .execute(serde_json::from_value::<Request>(request).unwrap().action)
            .unwrap();
        let requests = server.join().unwrap();
        assert!(requests[0].starts_with("POST /rest/tempo-timesheets/4/timesheet-approval "));
        assert_eq!(
            body(&requests[0]),
            json!({
                "user": { "key": "JIRAUSER1" }, "period": { "dateFrom": "2026-12-21" },
                "action": { "name": "submit", "comment": "", "reviewer": { "key": "boss" } },
            })
        );
        assert!(approval_path("../x", "log").is_err());
    }

    #[test]
    fn timesheet_works_without_a_schedule() {
        let (client, token, server) = serve(vec![(200, "[]"), (403, "")]);
        let report = Report::Timesheet {
            from: "2026-12-01".into(),
            to: "2026-12-31".into(),
        };
        let sheet = report.load(&client, &token, None, "u").unwrap();
        assert_eq!(sheet, json!({ "worklogs": [], "schedule": null }));
        let requests = server.join().unwrap();
        assert_eq!(body(&requests[0])["worker"], json!(["u"]));
        assert!(requests[1].contains("schedule?from=2026-12-01&to=2026-12-31 "));
    }

    #[test]
    fn report_actions_are_parsed() {
        let request = |text| serde_json::from_str::<Request>(text).unwrap().action;
        assert!(matches!(
            request(
                r#"{"id":1,"action":"search","jql":"filter = 1","fields":"status","limit":10}"#
            ),
            Action::Report(Report::Search { limit: 10, .. })
        ));
        assert!(matches!(
            request(r#"{"id":1,"action":"dashboards"}"#),
            Action::Report(Report::Dashboards)
        ));
        assert!(matches!(
            request(r#"{"id":1,"action":"statuses"}"#),
            Action::Statuses
        ));
        assert!(serde_json::from_str::<Request>(r#"{"id":1,"action":"unknown"}"#).is_err());
    }

    #[test]
    fn dashboard_keeps_only_what_is_shown() {
        let page = json!({ "layout": "BA", "gadgets": [
            { "id": "1", "errorMessage": "Нет модуля" },
            { "id": "2", "title": "Pie Chart", "column": 1, "amdModule": "jira-dashboard-items/piechart",
              "inlineHtml": "<b>", "userPrefs": { "fields": [{ "name": "statType", "value": "statuses" }] } },
        ]});
        let page = dashboard_page(&page);
        assert_eq!(page["layout"], "BA");
        assert_eq!(page["gadgets"][0]["error"], "Нет модуля");
        assert_eq!(page["gadgets"][0]["prefs"], json!({}));
        assert_eq!(page["gadgets"][1]["column"], 1);
        assert_eq!(page["gadgets"][1]["prefs"]["statType"], "statuses");
        assert!(!page.to_string().contains("<b>"));
    }

    #[test]
    fn issue_keys_cannot_change_the_api_path() {
        assert!(valid_key("DX_2-123"));
        for key in [
            "../myself",
            "DX-1/../myself",
            "DX-1?fields=secret",
            "DX-",
            "DX-1-2",
        ] {
            assert!(!valid_key(key));
        }
    }

    #[test]
    fn search_accepts_omitted_and_null_fields() {
        let page: Page = serde_json::from_str(
            r#"{"startAt":0,"maxResults":30,"total":1,"issues":[{"key":"DX-1","fields":{"summary":"Example","priority":null}}]}"#,
        ).unwrap();
        assert_eq!(page.issues[0].fields.summary, "Example");
        assert!(page.issues[0].fields.description.is_none());
    }

    #[test]
    fn status_category_reaches_the_interface() {
        let fields: Fields = serde_json::from_str(
            r#"{"summary":"Example","status":{"name":"Waiting","statusCategory":{"key":"indeterminate","id":4}}}"#,
        )
        .unwrap();
        assert_eq!(
            json!(fields)["status"]["statusCategory"]["key"],
            "indeterminate"
        );
    }
}
