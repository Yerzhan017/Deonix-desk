#![cfg_attr(all(target_os = "windows", not(test)), windows_subsystem = "windows")]

mod jira;
mod store;

use std::{error::Error, path::PathBuf, sync::mpsc, thread};
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    window::WindowBuilder,
};
use wry::{NewWindowResponse, WebViewBuilder};

fn main() {
    if let Err(error) = run() {
        eprintln!("Jira Desk: {error}");
        std::process::exit(1);
    }
}

fn data_dir() -> Option<PathBuf> {
    let from = |name| {
        std::env::var_os(name)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
    };
    if cfg!(target_os = "windows") {
        Some(from("APPDATA")?.join("JiraDesk"))
    } else if cfg!(target_os = "macos") {
        Some(from("HOME")?.join("Library/Application Support/JiraDesk"))
    } else {
        from("XDG_CONFIG_HOME")
            .or_else(|| Some(from("HOME")?.join(".config")))
            .map(|path| path.join("jira-desk"))
    }
}

fn run() -> Result<(), Box<dyn Error>> {
    let events = EventLoopBuilder::<jira::Reply>::with_user_event().build();
    let proxy = events.create_proxy();
    let (send, receive) = mpsc::channel::<jira::Request>();
    let client = jira::Client::new()?;
    thread::spawn(move || {
        let mut session = jira::Session::new(client, store::Store::new(data_dir()));
        for request in receive {
            if proxy.send_event(session.handle(request)).is_err() {
                break;
            }
        }
    });

    let builder = WindowBuilder::new()
        .with_title("Jira Desk")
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
    let html = include_str!("index.html").replace("/* APP_SCRIPT */", include_str!("app.js"));
    let builder = WebViewBuilder::new()
        .with_incognito(true)
        .with_background_color((0, 0, 0, 255))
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
            Event::UserEvent(reply) => {
                if let Ok(json) = serde_json::to_string(&reply) {
                    let _ = view.evaluate_script(&format!("window.receiveJira({json})"));
                }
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
