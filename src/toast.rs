//! Уведомления Windows.

use crate::watch::Notice;
use std::{path::Path, sync::Mutex};
use windows::{
    core::{Interface, HSTRING},
    Data::Xml::Dom::XmlDocument,
    Foundation::TypedEventHandler,
    UI::Notifications::{NotificationSetting, ToastNotification, ToastNotificationManager},
};
use windows_sys::Win32::System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ};

const APP_ID: &str = "DeoniX.DeonixDesk";
const ICON: &[u8] = include_bytes!("../assets/icon-64.png");
const KEPT: usize = 20;

pub struct Toasts {
    /// Пока уведомление хранится здесь, работает щелчок по нему.
    shown: Mutex<Vec<ToastNotification>>,
}

impl Toasts {
    /// Windows показывает уведомления обычной программы, только если её имя есть в реестре.
    pub fn new(dir: Option<&Path>) -> Self {
        register("DisplayName", "Deonix Desk");
        if let Some(dir) = dir {
            let icon = dir.join("icon.png");
            if std::fs::create_dir_all(dir)
                .and_then(|()| std::fs::write(&icon, ICON))
                .is_ok()
            {
                register("IconUri", &icon.to_string_lossy());
            }
        }
        Self {
            shown: Mutex::default(),
        }
    }

    pub fn show(&self, notice: &Notice, clicked: impl Fn() + Send + 'static) -> Result<(), String> {
        self.try_show(notice, clicked)
            .map_err(|error| format!("Windows не показала уведомление: {}", error.message()))?
    }

    fn try_show(
        &self,
        notice: &Notice,
        clicked: impl Fn() + Send + 'static,
    ) -> windows::core::Result<Result<(), String>> {
        let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_ID))?;
        // До первого показа Windows может ещё не знать программу, поэтому ошибку пропускаем.
        if notifier
            .Setting()
            .is_ok_and(|setting| setting != NotificationSetting::Enabled)
        {
            return Ok(Err(
                "Уведомления Deonix Desk выключены в параметрах Windows.".into(),
            ));
        }
        let document = XmlDocument::new()?;
        document.LoadXml(&HSTRING::from(markup(notice)))?;
        let toast = ToastNotification::CreateToastNotification(&document)?;
        toast.Activated(&TypedEventHandler::new(move |_, _| {
            clicked();
            Ok(())
        }))?;
        notifier.Show(&toast)?;
        let mut shown = self.shown.lock().unwrap();
        if shown.len() == KEPT {
            shown.remove(0);
        }
        shown.push(toast.cast()?);
        Ok(Ok(()))
    }
}

fn register(name: &str, value: &str) {
    let wide = |text: &str| text.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let key = wide(&format!("Software\\Classes\\AppUserModelId\\{APP_ID}"));
    let (name, value) = (wide(name), wide(value));
    // SAFETY: все строки заканчиваются нулём и живут до конца вызова, размер указан в байтах.
    unsafe {
        RegSetKeyValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            name.as_ptr(),
            REG_SZ,
            value.as_ptr().cast(),
            (value.len() * 2) as u32,
        );
    }
}

fn markup(notice: &Notice) -> String {
    let lines: String = std::iter::once(&notice.title)
        .chain(&notice.lines)
        .map(|line| format!("<text>{}</text>", escape(line)))
        .collect();
    format!("<toast><visual><binding template=\"ToastGeneric\">{lines}</binding></visual></toast>")
}

fn escape(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_control() && !matches!(c, '\u{FFFE}' | '\u{FFFF}'))
        .map(|c| match c {
            '&' => "&amp;".into(),
            '<' => "&lt;".into(),
            '>' => "&gt;".into(),
            c => c.to_string(),
        })
        .collect()
}
