//! Адреса Jira и сохранённые токены.
//!
//! Адреса лежат в `settings.json` открыто. Токены лежат в `tokens.dat`, который
//! целиком зашифрован Windows DPAPI: ключ привязан к учётной записи Windows,
//! и в самом файле его нет.

use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
};

const DEFAULT_SERVER: &str = "https://jira.data-integration.ru/";
pub const CAN_SAVE_TOKENS: bool = cfg!(windows);

#[derive(Serialize, Deserialize)]
struct Settings {
    servers: Vec<String>,
    #[serde(default = "enabled")]
    notifications: bool,
    /// Избранные доски по адресу Jira.
    #[serde(default)]
    boards: BTreeMap<String, Vec<Board>>,
    /// Последний открытый рабочий стол по адресу Jira.
    #[serde(default)]
    dashboards: BTreeMap<String, String>,
    /// Гаджеты под списком задач по адресу Jira, в том виде, в каком их прислала Jira.
    #[serde(default)]
    home: BTreeMap<String, Vec<serde_json::Value>>,
    #[serde(default)]
    appearance: Appearance,
    /// Токены сохранены уже в Deonix Desk, а не перешли из Jira Desk.
    #[serde(default)]
    own_tokens: bool,
}

fn enabled() -> bool {
    true
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Board {
    pub id: u64,
    pub name: String,
    #[serde(rename = "type", default)]
    pub kind: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Appearance {
    /// Фон окна. Названия понимает интерфейс.
    pub background: String,
    /// Движется ли фон.
    pub motion: bool,
}

impl Default for Appearance {
    fn default() -> Self {
        Self {
            background: "glow".into(),
            motion: true,
        }
    }
}

/// Переносит папку, оставшуюся от прежнего названия программы.
/// Токены из неё удалит `Store::new`.
/// Если перенести не вышло, программа продолжает работать со старой папкой.
pub fn adopt(old: PathBuf, new: PathBuf) -> PathBuf {
    if !new.exists() && old.is_dir() && fs::rename(&old, &new).is_err() {
        return old;
    }
    new
}

pub struct Store {
    dir: Option<PathBuf>,
    settings: Settings,
}

impl Store {
    /// Без папки адреса запоминаются только до закрытия приложения.
    pub fn new(dir: Option<PathBuf>) -> Self {
        let settings = dir
            .as_ref()
            .and_then(|dir| fs::read(dir.join("settings.json")).ok())
            .and_then(|data| serde_json::from_slice::<Settings>(&data).ok())
            .unwrap_or_else(|| Settings {
                servers: vec![DEFAULT_SERVER.into()],
                notifications: true,
                boards: BTreeMap::new(),
                dashboards: BTreeMap::new(),
                home: BTreeMap::new(),
                appearance: Appearance::default(),
                own_tokens: false,
            });
        let mut store = Self { dir, settings };
        store.drop_inherited_tokens();
        store
    }

    /// Один раз удаляет токены, которые остались от Jira Desk.
    fn drop_inherited_tokens(&mut self) {
        let Some(dir) = self.dir.as_ref().filter(|_| !self.settings.own_tokens) else {
            return;
        };
        let gone = match fs::remove_file(dir.join("tokens.dat")) {
            Ok(()) => true,
            Err(error) => error.kind() == io::ErrorKind::NotFound,
        };
        if gone {
            self.settings.own_tokens = true;
            // Если записать не вышло, проверка повторится при следующем запуске.
            let _ = self.save();
        }
    }

    pub fn servers(&self) -> &[String] {
        &self.settings.servers
    }

    /// Последний использованный адрес становится первым.
    pub fn remember_server(&mut self, server: &str) -> Result<(), String> {
        self.settings.servers.retain(|known| known != server);
        self.settings.servers.insert(0, server.into());
        self.save()
    }

    pub fn forget_server(&mut self, server: &str) -> Result<(), String> {
        self.set_token(server, None)?;
        self.settings.servers.retain(|known| known != server);
        self.settings.boards.remove(server);
        self.settings.dashboards.remove(server);
        self.settings.home.remove(server);
        self.save()
    }

    pub fn notifications(&self) -> bool {
        self.settings.notifications
    }

    pub fn set_notifications(&mut self, on: bool) -> Result<(), String> {
        self.settings.notifications = on;
        self.save()
    }

    pub fn appearance(&self) -> &Appearance {
        &self.settings.appearance
    }

    pub fn set_appearance(&mut self, appearance: Appearance) -> Result<(), String> {
        self.settings.appearance = appearance;
        self.save()
    }

    pub fn last_dashboard(&self, server: &str) -> Option<&str> {
        self.settings.dashboards.get(server).map(String::as_str)
    }

    pub fn set_last_dashboard(&mut self, server: &str, id: String) -> Result<(), String> {
        self.settings.dashboards.insert(server.into(), id);
        self.save()
    }

    /// None значит, что пользователь ещё ничего не выбирал.
    pub fn home(&self, server: &str) -> Option<&[serde_json::Value]> {
        self.settings.home.get(server).map(Vec::as_slice)
    }

    pub fn set_home(
        &mut self,
        server: &str,
        gadgets: Vec<serde_json::Value>,
    ) -> Result<(), String> {
        self.settings.home.insert(server.into(), gadgets);
        self.save()
    }

    pub fn favorite_boards(&self, server: &str) -> &[Board] {
        self.settings
            .boards
            .get(server)
            .map(Vec::as_slice)
            .unwrap_or_default()
    }

    /// Новая избранная доска встаёт первой.
    pub fn set_favorite(&mut self, server: &str, board: Board, on: bool) -> Result<(), String> {
        let boards = self.settings.boards.entry(server.into()).or_default();
        boards.retain(|known| known.id != board.id);
        if on {
            boards.insert(0, board);
        }
        self.save()
    }

    pub fn token(&self, server: &str) -> Option<String> {
        self.tokens().remove(server)
    }

    pub fn has_token(&self, server: &str) -> bool {
        self.tokens().contains_key(server)
    }

    pub fn set_token(&self, server: &str, token: Option<&str>) -> Result<(), String> {
        let mut tokens = self.tokens();
        match token {
            Some(token) => {
                tokens.insert(server.into(), token.into());
            }
            None if tokens.remove(server).is_none() => return Ok(()),
            None => {}
        }
        let failed = |_| "Не удалось изменить файл с сохранёнными токенами.".to_owned();
        let dir = self
            .dir
            .as_ref()
            .ok_or("Нет папки для сохранения токена.")?;
        let file = dir.join("tokens.dat");
        if tokens.is_empty() {
            return fs::remove_file(file).map_err(failed);
        }
        let plain = serde_json::to_vec(&tokens).map_err(|_| "Не удалось подготовить токен.")?;
        let sealed = protect(&plain).ok_or("Система не смогла зашифровать токен.")?;
        replace(&file, &sealed).map_err(failed)
    }

    /// Файл с другого компьютера или другой учётной записи не расшифруется.
    /// Тогда считаем, что сохранённых токенов нет.
    fn tokens(&self) -> BTreeMap<String, String> {
        self.dir
            .as_ref()
            .and_then(|dir| fs::read(dir.join("tokens.dat")).ok())
            .and_then(|sealed| unprotect(&sealed))
            .and_then(|plain| serde_json::from_slice(&plain).ok())
            .unwrap_or_default()
    }

    fn save(&self) -> Result<(), String> {
        let Some(dir) = &self.dir else {
            return Ok(());
        };
        serde_json::to_vec_pretty(&self.settings)
            .map_err(io::Error::from)
            .and_then(|data| replace(&dir.join("settings.json"), &data))
            .map_err(|_| "Не удалось сохранить настройки.".into())
    }
}

/// Пишет рядом и переименовывает, чтобы сбой не оставил половину файла.
fn replace(file: &Path, data: &[u8]) -> io::Result<()> {
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir)?;
    }
    let draft = file.with_extension("tmp");
    fs::write(&draft, data)?;
    fs::rename(draft, file)
}

#[cfg(windows)]
fn protect(data: &[u8]) -> Option<Vec<u8>> {
    dpapi(data, true)
}

#[cfg(windows)]
fn unprotect(data: &[u8]) -> Option<Vec<u8>> {
    dpapi(data, false)
}

#[cfg(windows)]
fn dpapi(data: &[u8], seal: bool) -> Option<Vec<u8>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len().try_into().ok()?,
        pbData: data.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // SAFETY: input указывает на data, которая живёт до конца вызова и не изменяется.
    // При успехе система выделяет output, мы копируем его и освобождаем через LocalFree.
    unsafe {
        let done = if seal {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if done == 0 || output.pbData.is_null() {
            return None;
        }
        let result = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        Some(result)
    }
}

#[cfg(not(windows))]
fn protect(_: &[u8]) -> Option<Vec<u8>> {
    None
}

#[cfg(not(windows))]
fn unprotect(_: &[u8]) -> Option<Vec<u8>> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn servers_survive_restart_with_the_last_used_first() {
        let dir = tempfile::tempdir().unwrap();
        let open = || Store::new(Some(dir.path().join("nested")));
        assert_eq!(open().servers(), [DEFAULT_SERVER]);
        open().remember_server("https://other.example/").unwrap();
        assert_eq!(open().servers(), ["https://other.example/", DEFAULT_SERVER]);
        open().remember_server(DEFAULT_SERVER).unwrap();
        assert_eq!(open().servers(), [DEFAULT_SERVER, "https://other.example/"]);
        open().forget_server("https://other.example/").unwrap();
        assert_eq!(open().servers(), [DEFAULT_SERVER]);
    }

    #[test]
    fn renamed_program_keeps_settings_but_not_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let (old, new) = (dir.path().join("JiraDesk"), dir.path().join("DeonixDesk"));
        assert_eq!(adopt(old.clone(), new.clone()), new);
        assert!(!new.exists());
        Store::new(Some(old.clone()))
            .remember_server("https://a/")
            .unwrap();
        fs::write(old.join("tokens.dat"), b"sealed").unwrap();
        assert_eq!(adopt(old.clone(), new.clone()), new);
        assert!(!old.exists());
        // Настройки Jira Desk не знают об этой отметке.
        let file = new.join("settings.json");
        let mut settings: serde_json::Value =
            serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        settings.as_object_mut().unwrap().remove("own_tokens");
        fs::write(&file, settings.to_string()).unwrap();
        assert_eq!(Store::new(Some(new.clone())).servers()[0], "https://a/");
        assert!(!new.join("tokens.dat").exists());
        // Токен, сохранённый уже в Deonix Desk, остаётся.
        fs::write(new.join("tokens.dat"), b"sealed").unwrap();
        Store::new(Some(new.clone()));
        assert_eq!(fs::read(new.join("tokens.dat")).unwrap(), b"sealed");
        // Новая папка важнее, даже если старая появится снова.
        fs::create_dir(&old).unwrap();
        assert_eq!(adopt(old.clone(), new.clone()), new);
        assert!(old.exists() && new.join("tokens.dat").exists());
    }

    #[test]
    fn old_settings_gain_new_options() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("settings.json"),
            r#"{"servers":["https://a/"]}"#,
        )
        .unwrap();
        let open = || Store::new(Some(dir.path().into()));
        assert_eq!(open().servers(), ["https://a/"]);
        assert!(open().notifications());
        open().set_notifications(false).unwrap();
        assert!(!open().notifications());
        assert_eq!(open().appearance(), &Appearance::default());
        let plain = Appearance {
            background: "plain".into(),
            motion: false,
        };
        open().set_appearance(plain.clone()).unwrap();
        assert_eq!(open().appearance(), &plain);
        let board = |id| Board {
            id,
            name: format!("Доска {id}"),
            kind: "kanban".into(),
        };
        open().set_favorite("https://a/", board(1), true).unwrap();
        open().set_favorite("https://a/", board(2), true).unwrap();
        assert_eq!(open().favorite_boards("https://a/"), [board(2), board(1)]);
        assert!(open().favorite_boards("https://b/").is_empty());
        open().set_favorite("https://a/", board(2), false).unwrap();
        assert_eq!(open().favorite_boards("https://a/"), [board(1)]);
        assert_eq!(open().home("https://a/"), None);
        let gadget = serde_json::json!({ "module": "stats", "prefs": { "id": "1" } });
        open().set_home("https://a/", vec![gadget.clone()]).unwrap();
        assert_eq!(open().home("https://a/"), Some(&[gadget][..]));
        open().set_home("https://a/", Vec::new()).unwrap();
        assert_eq!(open().home("https://a/"), Some(&[][..]));
    }

    #[cfg(windows)]
    #[test]
    fn tokens_are_encrypted_on_disk() {
        let dir = tempfile::tempdir().unwrap();
        let open = || Store::new(Some(dir.path().into()));
        let file = dir.path().join("tokens.dat");
        open().set_token("https://a/", Some("secret-one")).unwrap();
        open().set_token("https://b/", Some("secret-two")).unwrap();
        assert_eq!(open().token("https://a/").as_deref(), Some("secret-one"));
        let sealed = fs::read(&file).unwrap();
        for text in [&b"secret"[..], b"https"] {
            assert!(!sealed.windows(text.len()).any(|part| part == text));
        }
        open().set_token("https://a/", None).unwrap();
        assert!(!open().has_token("https://a/"));
        assert!(open().has_token("https://b/"));
        fs::write(&file, b"damaged").unwrap();
        assert!(!open().has_token("https://b/"));
        open().set_token("https://b/", Some("again")).unwrap();
        open().set_token("https://b/", None).unwrap();
        assert!(!file.exists());
    }

    #[cfg(not(windows))]
    #[test]
    fn tokens_are_never_written_without_encryption() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(Some(dir.path().into()));
        assert!(store.set_token("https://a/", Some("secret")).is_err());
        assert!(!dir.path().join("tokens.dat").exists());
        assert!(!dir.path().join("tokens.tmp").exists());
    }
}
