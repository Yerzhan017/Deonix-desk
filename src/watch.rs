//! Следит за новыми комментариями в задачах, назначенных на пользователя.

use crate::jira::Client;
use reqwest::header::HeaderValue;
use serde::Deserialize;
use std::{
    collections::HashMap,
    sync::{mpsc, Arc},
    thread,
    time::Duration,
};

const INTERVAL: Duration = Duration::from_secs(60);
const SEPARATE_NOTICES: usize = 4;

pub struct Notice {
    /// Ключ задачи, которую открыть по щелчку.
    pub key: Option<String>,
    pub title: String,
    pub lines: Vec<String>,
}

pub type Notifier = Arc<dyn Fn(Notice) -> Result<(), String> + Send + Sync>;

/// Работает, пока существует: при удалении поток завершается.
pub struct Watcher {
    _stop: mpsc::Sender<()>,
}

impl Watcher {
    pub fn start(client: Client, token: HeaderValue, me: String, notify: Notifier) -> Self {
        let (stop, stopped) = mpsc::channel::<()>();
        thread::spawn(move || {
            let mut seen = Seen::default();
            loop {
                let mut notices = Vec::new();
                let result = poll(&client, &token, &me, &mut seen, &mut notices);
                if matches!(stopped.try_recv(), Err(mpsc::TryRecvError::Disconnected)) {
                    return;
                }
                for notice in grouped(notices) {
                    let _ = notify(notice);
                }
                // С отозванным токеном повторять бессмысленно, Jira может включить капчу.
                if result.is_err_and(|error| error.starts_with("Jira не приняла токен"))
                {
                    return;
                }
                if !matches!(
                    stopped.recv_timeout(INTERVAL),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ) {
                    return;
                }
            }
        });
        Self { _stop: stop }
    }
}

/// Время Jira сравнивается как текст: для одного пользователя формат и смещение одинаковы.
#[derive(Default)]
struct Seen {
    updated: HashMap<String, String>,
    latest: Option<String>,
}

impl Seen {
    /// С какого момента комментарии новые. `None` означает, что задача не менялась
    /// или сравнивать ещё не с чем.
    fn threshold(&self, issue: &Issue) -> Option<String> {
        match self.updated.get(&issue.key) {
            Some(known) if *known == issue.fields.updated => None,
            Some(known) => Some(known.clone()),
            None => self.latest.clone(),
        }
    }
}

fn poll(
    client: &Client,
    token: &HeaderValue,
    me: &str,
    seen: &mut Seen,
    notices: &mut Vec<Notice>,
) -> Result<(), String> {
    let page: Page = client.get(
        "search",
        token,
        &[
            ("jql", "assignee = currentUser() ORDER BY updated DESC"),
            ("fields", "summary,updated"),
            ("maxResults", "50"),
        ],
    )?;
    for issue in &page.issues {
        if let Some(since) = seen.threshold(issue) {
            let comments: Comments = client.get(
                &format!("issue/{}/comment", issue.key),
                token,
                &[("orderBy", "-created"), ("maxResults", "20")],
            )?;
            notices.extend(fresh(issue, &comments.comments, &since, me));
        }
        // Запоминаем только после успешного чтения, чтобы при сбое повторить.
        seen.updated
            .insert(issue.key.clone(), issue.fields.updated.clone());
    }
    let newest = page.issues.into_iter().map(|issue| issue.fields.updated);
    seen.latest = newest.chain(seen.latest.take()).max();
    Ok(())
}

fn fresh(issue: &Issue, comments: &[Comment], since: &str, me: &str) -> Vec<Notice> {
    comments
        .iter()
        .rev()
        .filter(|comment| comment.created.as_str() > since)
        .filter(|comment| comment.author.as_ref().and_then(|a| a.name.as_deref()) != Some(me))
        .map(|comment| Notice {
            key: Some(issue.key.clone()),
            title: format!(
                "{} · {}",
                issue.key,
                comment.author.as_ref().map_or("Новый комментарий", |a| a
                    .display_name
                    .as_str())
            ),
            lines: vec![
                shorten(&issue.fields.summary, 100),
                shorten(&comment.body, 200),
            ],
        })
        .collect()
}

fn grouped(mut notices: Vec<Notice>) -> Vec<Notice> {
    if notices.len() > SEPARATE_NOTICES {
        let rest = notices.split_off(SEPARATE_NOTICES - 1);
        notices.push(Notice {
            key: None,
            title: format!("Ещё новых комментариев: {}", rest.len()),
            lines: vec!["Откройте Deonix Desk, чтобы посмотреть.".into()],
        });
    }
    notices
}

fn shorten(text: &str, limit: usize) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() <= limit {
        return text;
    }
    text.chars().take(limit).chain(['…']).collect()
}

#[derive(Deserialize)]
struct Page {
    issues: Vec<Issue>,
}

#[derive(Deserialize)]
struct Issue {
    key: String,
    fields: Fields,
}

#[derive(Deserialize)]
struct Fields {
    summary: String,
    updated: String,
}

#[derive(Deserialize)]
struct Comments {
    comments: Vec<Comment>,
}

#[derive(Deserialize)]
struct Comment {
    author: Option<Author>,
    #[serde(default)]
    body: String,
    created: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Author {
    name: Option<String>,
    display_name: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn issue(key: &str, updated: &str) -> Issue {
        Issue {
            key: key.into(),
            fields: Fields {
                summary: "Пример".into(),
                updated: updated.into(),
            },
        }
    }

    fn comment(name: &str, created: &str) -> Comment {
        Comment {
            author: Some(Author {
                name: Some(name.into()),
                display_name: name.to_uppercase(),
            }),
            body: "Текст\n\nответа".into(),
            created: created.into(),
        }
    }

    #[test]
    fn only_changed_issues_are_checked() {
        let mut seen = Seen::default();
        assert_eq!(seen.threshold(&issue("DX-1", "10")), None);
        seen.updated.insert("DX-1".into(), "10".into());
        seen.latest = Some("15".into());
        assert_eq!(seen.threshold(&issue("DX-1", "10")), None);
        assert_eq!(seen.threshold(&issue("DX-1", "20")).as_deref(), Some("10"));
        // Недавно назначенная задача не поднимает старую переписку.
        assert_eq!(seen.threshold(&issue("DX-2", "20")).as_deref(), Some("15"));
    }

    #[test]
    fn own_and_old_comments_are_silent() {
        let comments = [
            comment("anna", "14"),
            comment("me", "13"),
            comment("oleg", "12"),
            comment("anna", "10"),
        ];
        let notices = fresh(&issue("DX-1", "14"), &comments, "10", "me");
        let titles: Vec<_> = notices.iter().map(|n| n.title.as_str()).collect();
        assert_eq!(titles, ["DX-1 · OLEG", "DX-1 · ANNA"]);
        assert_eq!(notices[0].lines, ["Пример", "Текст ответа"]);
    }

    #[test]
    fn many_comments_are_grouped() {
        let comments: Vec<_> = (0..9).map(|n| comment("anna", &format!("2{n}"))).collect();
        let notices = grouped(fresh(&issue("DX-1", "30"), &comments, "10", "me"));
        assert_eq!(notices.len(), SEPARATE_NOTICES);
        assert_eq!(notices[3].title, "Ещё новых комментариев: 6");
    }
}
