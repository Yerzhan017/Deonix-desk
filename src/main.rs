#![cfg_attr(all(target_os = "windows", not(test)), windows_subsystem = "windows")]

mod jira;
mod store;
#[cfg(target_os = "windows")]
mod toast;
mod watch;

#[cfg(target_os = "windows")]
use serde_json::json;
use std::{
    error::Error,
    path::{Path, PathBuf},
    sync::mpsc,
    thread,
};
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    window::WindowBuilder,
};
use wry::{NewWindowResponse, WebContext, WebViewBuilder};

fn main() {
    if let Err(error) = run() {
        eprintln!("Deonix Desk: {error}");
        #[cfg(target_os = "windows")]
        show_error(&error.to_string());
        std::process::exit(1);
    }
}

/// У оконной программы нет консоли, поэтому причину показываем в окне.
#[cfg(target_os = "windows")]
fn show_error(error: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
    let wide = |text: &str| text.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let title = wide("Deonix Desk");
    let text = wide(&format!(
        "Не удалось запустить программу. Проверьте, что установлен Microsoft Edge WebView2 Runtime.\n\n{error}"
    ));
    // SAFETY: обе строки заканчиваются нулём и живут до закрытия окна.
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}

fn data_dir() -> Option<PathBuf> {
    let from = |name| {
        std::env::var_os(name)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
    };
    if cfg!(target_os = "windows") {
        let base = from("APPDATA")?;
        Some(store::adopt(base.join("JiraDesk"), base.join("DeonixDesk")))
    } else if cfg!(target_os = "macos") {
        let base = from("HOME")?.join("Library/Application Support");
        Some(store::adopt(base.join("JiraDesk"), base.join("DeonixDesk")))
    } else {
        from("XDG_CONFIG_HOME")
            .or_else(|| Some(from("HOME")?.join(".config")))
            .map(|base| store::adopt(base.join("jira-desk"), base.join("deonix-desk")))
    }
}

enum AppEvent {
    Reply(jira::Reply),
    /// Появился комментарий к задаче.
    #[cfg(target_os = "windows")]
    Commented(Option<String>),
    /// Пользователь щёлкнул по уведомлению.
    #[cfg(target_os = "windows")]
    Open(Option<String>),
}

#[cfg(target_os = "windows")]
fn notifier(
    proxy: tao::event_loop::EventLoopProxy<AppEvent>,
    dir: Option<&Path>,
) -> Option<watch::Notifier> {
    let toasts = toast::Toasts::new(dir);
    // Прокси нельзя использовать из нескольких потоков сразу, поэтому он под замком.
    let proxy = std::sync::Mutex::new(proxy);
    Some(std::sync::Arc::new(move |notice: watch::Notice| {
        let proxy = proxy.lock().unwrap().clone();
        let _ = proxy.send_event(AppEvent::Commented(notice.key.clone()));
        let key = notice.key.clone();
        toasts.show(&notice, move || {
            let _ = proxy.send_event(AppEvent::Open(key.clone()));
        })
    }))
}

#[cfg(not(target_os = "windows"))]
fn notifier(
    _: tao::event_loop::EventLoopProxy<AppEvent>,
    _: Option<&Path>,
) -> Option<watch::Notifier> {
    None
}

fn run() -> Result<(), Box<dyn Error>> {
    let events = EventLoopBuilder::<AppEvent>::with_user_event().build();
    let proxy = events.create_proxy();
    let (send, receive) = mpsc::channel::<jira::Request>();
    let client = jira::Client::new()?;
    let dir = data_dir();
    let notify = notifier(events.create_proxy(), dir.as_deref());
    thread::spawn(move || {
        let mut session = jira::Session::new(client, store::Store::new(dir), notify);
        for request in receive {
            let proxy = proxy.clone();
            session.handle(request, move |reply| {
                let _ = proxy.send_event(AppEvent::Reply(reply));
            });
        }
    });

    let builder = WindowBuilder::new()
        .with_title("Deonix Desk")
        .with_inner_size(LogicalSize::new(1150., 770.))
        .with_min_inner_size(LogicalSize::new(640., 470.));
    #[cfg(target_os = "windows")]
    let builder = {
        use tao::{
            dpi::PhysicalSize,
            platform::windows::{IconExtWindows, WindowBuilderExtWindows},
            window::Icon,
        };
        let icon = |size| Icon::from_resource(1, Some(PhysicalSize::new(size, size))).ok();
        builder
            .with_window_icon(icon(32))
            .with_taskbar_icon(icon(48))
    };
    let window = builder.build(&events)?;
    let html = include_str!("index.html")
        .replace("/* APP_SCRIPT */", include_str!("app.js"))
        .replace("/* DASHBOARD_SCRIPT */", include_str!("dashboard.js"))
        .replace("/* TEMPO_SCRIPT */", include_str!("tempo.js"));
    // Без этого WebView2 держит служебные файлы рядом с программой.
    let cache = if cfg!(target_os = "windows") {
        std::env::var_os("LOCALAPPDATA").map(|path| PathBuf::from(path).join("DeonixDesk"))
    } else {
        None
    };
    let mut context = WebContext::new(cache);
    let builder = WebViewBuilder::new_with_web_context(&mut context)
        .with_incognito(true)
        .with_background_color((14, 20, 29, 255))
        .with_html(html)
        .with_navigation_handler(|url| url == "about:blank" || url.starts_with("data:text/html"))
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_ipc_handler(move |message| {
            if let Ok(request) = serde_json::from_str(message.body()) {
                let _ = send.send(request);
            }
        });

    #[cfg(target_os = "linux")]
    let view = {
        use tao::platform::unix::WindowExtUnix;
        use wry::WebViewBuilderExtUnix;
        builder.build_gtk(window.default_vbox().ok_or("GTK container unavailable")?)?
    };
    #[cfg(not(target_os = "linux"))]
    let view = builder.build(&window)?;

    events.run(move |event, _, flow| {
        let _window = &window;
        *flow = ControlFlow::Wait;
        match event {
            Event::UserEvent(AppEvent::Reply(reply)) => {
                if let Ok(json) = serde_json::to_string(&reply) {
                    let _ = view.evaluate_script(&format!("window.receiveJira({json})"));
                }
            }
            #[cfg(target_os = "windows")]
            Event::UserEvent(AppEvent::Commented(key)) => {
                let _ = view.evaluate_script(&format!("window.commentAdded({})", json!(key)));
            }
            #[cfg(target_os = "windows")]
            Event::UserEvent(AppEvent::Open(key)) => {
                _window.set_minimized(false);
                _window.set_focus();
                let _ = view.evaluate_script(&format!("window.openIssue({})", json!(key)));
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                *flow = ControlFlow::Exit;
            }
            _ => {}
        }
    });
}
