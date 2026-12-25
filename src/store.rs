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
}

pub struct Store {
    dir: Option<PathBuf>,
    servers: Vec<String>,
}

impl Store {
    /// Без папки адреса запоминаются только до закрытия приложения.
    pub fn new(dir: Option<PathBuf>) -> Self {
        let servers = dir
            .as_ref()
            .and_then(|dir| fs::read(dir.join("settings.json")).ok())
            .and_then(|data| serde_json::from_slice::<Settings>(&data).ok())
            .map(|settings| settings.servers)
            .unwrap_or_else(|| vec![DEFAULT_SERVER.into()]);
        Self { dir, servers }
    }

    pub fn servers(&self) -> &[String] {
        &self.servers
    }

    /// Последний использованный адрес становится первым.
    pub fn remember_server(&mut self, server: &str) -> Result<(), String> {
        self.servers.retain(|known| known != server);
        self.servers.insert(0, server.into());
        self.save_servers()
    }

    pub fn forget_server(&mut self, server: &str) -> Result<(), String> {
        self.set_token(server, None)?;
        self.servers.retain(|known| known != server);
        self.save_servers()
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

    fn save_servers(&self) -> Result<(), String> {
        let Some(dir) = &self.dir else {
            return Ok(());
        };
        let settings = Settings {
            servers: self.servers.clone(),
        };
        serde_json::to_vec_pretty(&settings)
            .map_err(io::Error::from)
            .and_then(|data| replace(&dir.join("settings.json"), &data))
            .map_err(|_| "Не удалось сохранить список адресов.".into())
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
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }
}
