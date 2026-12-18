use std::collections::{HashMap, HashSet};

use chrono::{DateTime, NaiveDateTime};
use sha1::{Digest, Sha1};
use sqlx::Row;

use crate::{ChatStore, StoreError};

#[derive(Debug, Clone, Default)]
pub(crate) struct TaskSidebarMetadata {
    pub(crate) missing: bool,
    pub(crate) title: Option<String>,
    pub(crate) status: Option<String>,
    pub(crate) assignee_full_name: Option<String>,
    pub(crate) due_at: Option<String>,
    pub(crate) completed_at: Option<String>,
}

#[derive(Debug, Default)]
pub(crate) struct SidebarMetadataBatch {
    pub(crate) tasks: HashMap<(i64, String), TaskSidebarMetadata>,
    pub(crate) ai_bot_ids: HashMap<(i64, String), String>,
}

#[derive(Debug, Clone)]
struct HubTaskRow {
    id: String,
    title: Option<String>,
    status: Option<String>,
    assignee_full_name: Option<String>,
    due_at: Option<String>,
    completed_at: Option<String>,
    reviewed_at: Option<String>,
    submitted_at: Option<String>,
    updated_at: Option<String>,
    created_at: Option<String>,
    assignee_user_id: i64,
    assignee_user_ids: Vec<i64>,
    created_by_user_id: i64,
    controller_user_id: i64,
    observer_user_ids: Vec<i64>,
    department_id: Option<String>,
    visibility_scope: String,
}

#[derive(Debug, Clone)]
struct ViewerSecurityContext {
    user_id: i64,
    role: String,
    use_custom_permissions: bool,
    custom_permissions: HashSet<String>,
    department: Option<String>,
    department_roles: HashMap<String, HashSet<String>>,
}

fn clean(value: Option<String>) -> Option<String> {
    value
        .map(|item| item.trim().to_string())
        .filter(|item| !item.is_empty())
}

fn parse_id_list(raw: Option<String>) -> Vec<i64> {
    let Some(raw) = raw else { return Vec::new() };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return Vec::new();
    };
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    item.as_i64()
                        .or_else(|| item.as_str().and_then(|v| v.parse().ok()))
                })
                .filter(|item| *item > 0)
                .collect()
        })
        .unwrap_or_default()
}

fn normalize_scope(raw: Option<String>) -> String {
    match raw.unwrap_or_default().trim().to_ascii_lowercase().as_str() {
        "global" => "global".to_string(),
        "department" => "department".to_string(),
        "department_managers" => "department_managers".to_string(),
        _ => "private".to_string(),
    }
}

fn normalize_department_name(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn casefold_compat(value: &str) -> String {
    // Rust lowercase is not a complete Unicode casefold; cover the common German sharp-s expansion explicitly.
    value
        .replace(['ß', 'ẞ'], "ss")
        .chars()
        .flat_map(char::to_lowercase)
        .collect()
}

fn department_id_from_name(value: Option<&str>) -> Option<String> {
    let normalized = normalize_department_name(value?);
    if normalized.is_empty() {
        return None;
    }
    let digest = Sha1::digest(casefold_compat(&normalized).as_bytes());
    Some(format!("dept-{}", hex_prefix(&digest, 20)))
}

fn hex_prefix(bytes: &[u8], hex_chars: usize) -> String {
    bytes
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>()[..hex_chars]
        .to_string()
}

fn valid_python_iso(raw: &str) -> bool {
    let value = raw.trim();
    if value.is_empty() || DateTime::parse_from_rfc3339(value).is_ok() {
        return !value.is_empty();
    }
    let normalized = value.replacen(' ', "T", 1);
    ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S"]
        .iter()
        .any(|format| NaiveDateTime::parse_from_str(&normalized, format).is_ok())
}

fn clean_iso(value: Option<String>) -> Option<String> {
    clean(value).filter(|item| valid_python_iso(item))
}

fn completed_at(task: &HubTaskRow) -> Option<String> {
    if !task.status.as_deref()?.trim().eq_ignore_ascii_case("done") {
        return None;
    }
    [
        task.completed_at.clone(),
        task.reviewed_at.clone(),
        task.submitted_at.clone(),
        task.updated_at.clone(),
        task.created_at.clone(),
    ]
    .into_iter()
    .find_map(clean_iso)
}

fn participant_ids(task: &HubTaskRow, delegates: &HashMap<i64, HashSet<i64>>) -> HashSet<i64> {
    let mut participants = HashSet::new();
    let mut assignees = Vec::new();
    if task.assignee_user_id > 0 {
        assignees.push(task.assignee_user_id);
    }
    assignees.extend(task.assignee_user_ids.iter().copied());
    for assignee in assignees {
        participants.insert(assignee);
        if let Some(active_delegates) = delegates.get(&assignee) {
            participants.extend(active_delegates.iter().copied());
        }
    }
    if task.created_by_user_id > 0 {
        participants.insert(task.created_by_user_id);
    }
    if task.controller_user_id > 0 {
        participants.insert(task.controller_user_id);
    }
    participants.extend(task.observer_user_ids.iter().copied());
    participants
}

fn department_ids_for_roles(viewer: &ViewerSecurityContext, roles: &[&str]) -> HashSet<String> {
    let allowed = roles.iter().copied().collect::<HashSet<_>>();
    let mut ids = viewer
        .department_roles
        .iter()
        .filter_map(|(department_id, roles_for_department)| {
            roles_for_department
                .iter()
                .any(|role| allowed.contains(role.as_str()))
                .then_some(department_id.clone())
        })
        .collect::<HashSet<_>>();
    if ids.is_empty() && allowed.contains("member") {
        if let Some(fallback) = department_id_from_name(viewer.department.as_deref()) {
            ids.insert(fallback);
        }
    }
    ids
}

fn can_view_task(
    viewer: &ViewerSecurityContext,
    task: &HubTaskRow,
    delegates: &HashMap<i64, HashSet<i64>>,
) -> bool {
    if viewer.role.trim().eq_ignore_ascii_case("admin")
        || (viewer.use_custom_permissions && viewer.custom_permissions.contains("tasks.manage_all"))
    {
        return true;
    }
    if participant_ids(task, delegates).contains(&viewer.user_id) {
        return true;
    }
    let Some(department_id) = clean(task.department_id.clone()) else {
        return false;
    };
    match task.visibility_scope.as_str() {
        "global" => true,
        "department" => {
            department_ids_for_roles(viewer, &["member", "manager"]).contains(&department_id)
        }
        "department_managers" => {
            department_ids_for_roles(viewer, &["manager"]).contains(&department_id)
        }
        _ => false,
    }
}

fn public_metadata(task: &HubTaskRow) -> TaskSidebarMetadata {
    TaskSidebarMetadata {
        missing: false,
        title: clean(task.title.clone()),
        status: clean(task.status.clone()),
        assignee_full_name: clean(task.assignee_full_name.clone()),
        due_at: clean(task.due_at.clone()),
        completed_at: completed_at(task),
    }
}

impl ChatStore {
    pub(crate) async fn load_sidebar_metadata_batch(
        &self,
        task_ids: &[String],
        conversation_ids: &[String],
        user_ids: &[i64],
    ) -> Result<SidebarMetadataBatch, StoreError> {
        let mut task_ids = task_ids
            .iter()
            .map(|item| item.trim().to_string())
            .filter(|item| !item.is_empty())
            .collect::<Vec<_>>();
        task_ids.sort();
        task_ids.dedup();
        let mut conversation_ids = conversation_ids
            .iter()
            .map(|item| item.trim().to_string())
            .filter(|item| !item.is_empty())
            .collect::<Vec<_>>();
        conversation_ids.sort();
        conversation_ids.dedup();
        let user_ids_i32 = user_ids
            .iter()
            .copied()
            .filter(|user_id| *user_id > 0 && *user_id <= i64::from(i32::MAX))
            .map(|user_id| user_id as i32)
            .collect::<Vec<_>>();
        let mut result = SidebarMetadataBatch::default();

        if !conversation_ids.is_empty() && !user_ids_i32.is_empty() {
            match sqlx::query(
                "SELECT user_id, conversation_id, bot_id FROM app.ai_bot_conversations \
                 WHERE conversation_id = ANY($1) AND user_id = ANY($2)",
            )
            .bind(&conversation_ids)
            .bind(&user_ids_i32)
            .fetch_all(&self.pool)
            .await
            {
                Ok(rows) => {
                    for row in rows {
                        let bot_id = clean(row.get::<Option<String>, _>("bot_id"));
                        if let Some(bot_id) = bot_id {
                            result.ai_bot_ids.insert(
                                (
                                    i64::from(row.get::<i32, _>("user_id")),
                                    row.get::<String, _>("conversation_id"),
                                ),
                                bot_id,
                            );
                        }
                    }
                }
                Err(error) => {
                    tracing::warn!(error = %error, "ai bot conversation metadata lookup failed");
                }
            }
        }

        if task_ids.is_empty() || user_ids_i32.is_empty() {
            return Ok(result);
        }

        let task_rows = sqlx::query(
            "SELECT id, title, status, assignee_full_name, due_at, completed_at, reviewed_at, submitted_at, \
                    updated_at, created_at, assignee_user_id, assignee_user_ids, created_by_user_id, \
                    controller_user_id, observer_user_ids, department_id, visibility_scope \
             FROM app.hub_tasks WHERE id = ANY($1)",
        )
        .bind(&task_ids)
        .fetch_all(&self.pool)
        .await?;
        let mut tasks = HashMap::new();
        let mut assignee_ids = HashSet::new();
        for row in task_rows {
            let assignee_user_ids =
                parse_id_list(row.get::<Option<String>, _>("assignee_user_ids"));
            let scalar_assignee = row
                .get::<Option<i32>, _>("assignee_user_id")
                .map(i64::from)
                .unwrap_or(0);
            if scalar_assignee > 0 {
                assignee_ids.insert(scalar_assignee);
            }
            assignee_ids.extend(assignee_user_ids.iter().copied());
            let task = HubTaskRow {
                id: row.get("id"),
                title: row.get("title"),
                status: row.get("status"),
                assignee_full_name: row.get("assignee_full_name"),
                due_at: row.get("due_at"),
                completed_at: row.get("completed_at"),
                reviewed_at: row.get("reviewed_at"),
                submitted_at: row.get("submitted_at"),
                updated_at: row.get("updated_at"),
                created_at: row.get("created_at"),
                assignee_user_id: scalar_assignee,
                assignee_user_ids,
                created_by_user_id: row
                    .get::<Option<i32>, _>("created_by_user_id")
                    .map(i64::from)
                    .unwrap_or(0),
                controller_user_id: row
                    .get::<Option<i32>, _>("controller_user_id")
                    .map(i64::from)
                    .unwrap_or(0),
                observer_user_ids: parse_id_list(row.get::<Option<String>, _>("observer_user_ids")),
                department_id: row.get("department_id"),
                visibility_scope: normalize_scope(row.get::<Option<String>, _>("visibility_scope")),
            };
            tasks.insert(task.id.clone(), task);
        }

        let viewer_rows = sqlx::query(
            "SELECT id, role, use_custom_permissions, custom_permissions_json, department \
             FROM app.users WHERE id = ANY($1)",
        )
        .bind(&user_ids_i32)
        .fetch_all(&self.pool)
        .await?;
        let membership_rows = sqlx::query(
            "SELECT user_id, department_id, role FROM app.department_memberships \
             WHERE user_id = ANY($1) AND is_active = true",
        )
        .bind(&user_ids_i32)
        .fetch_all(&self.pool)
        .await?;
        let mut memberships: HashMap<i64, HashMap<String, HashSet<String>>> = HashMap::new();
        for row in membership_rows {
            let role = match row
                .get::<Option<String>, _>("role")
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase()
                .as_str()
            {
                "manager" => "manager",
                _ => "member",
            };
            let department_id = row
                .get::<Option<String>, _>("department_id")
                .unwrap_or_default()
                .trim()
                .to_string();
            if !department_id.is_empty() {
                memberships
                    .entry(i64::from(row.get::<i32, _>("user_id")))
                    .or_default()
                    .entry(department_id)
                    .or_default()
                    .insert(role.to_string());
            }
        }
        let mut viewers = Vec::new();
        for row in viewer_rows {
            let user_id = i64::from(row.get::<i32, _>("id"));
            let custom_permissions = serde_json::from_str::<serde_json::Value>(
                &row.get::<Option<String>, _>("custom_permissions_json")
                    .unwrap_or_else(|| "[]".to_string()),
            )
            .ok()
            .and_then(|value| value.as_array().cloned())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|item| item.as_str().map(str::trim).map(str::to_string))
            .filter(|item| !item.is_empty())
            .collect();
            viewers.push(ViewerSecurityContext {
                user_id,
                role: row.get::<Option<String>, _>("role").unwrap_or_default(),
                use_custom_permissions: row.get::<bool, _>("use_custom_permissions"),
                custom_permissions,
                department: row.get("department"),
                department_roles: memberships.remove(&user_id).unwrap_or_default(),
            });
        }

        let assignee_i32 = assignee_ids
            .into_iter()
            .filter(|user_id| *user_id > 0 && *user_id <= i64::from(i32::MAX))
            .map(|user_id| user_id as i32)
            .collect::<Vec<_>>();
        let delegate_rows = if assignee_i32.is_empty() {
            Vec::new()
        } else {
            sqlx::query(
                "SELECT l.owner_user_id, l.delegate_user_id FROM app.task_delegate_user_links l \
                 JOIN app.users du ON du.id = l.delegate_user_id \
                 WHERE l.owner_user_id = ANY($1) AND l.is_active = true AND du.is_active = true",
            )
            .bind(&assignee_i32)
            .fetch_all(&self.pool)
            .await?
        };
        let mut delegates: HashMap<i64, HashSet<i64>> = HashMap::new();
        for row in delegate_rows {
            delegates
                .entry(i64::from(row.get::<i32, _>("owner_user_id")))
                .or_default()
                .insert(i64::from(row.get::<i32, _>("delegate_user_id")));
        }

        for viewer in viewers {
            for task_id in &task_ids {
                let key = (viewer.user_id, task_id.clone());
                let metadata = tasks.get(task_id).map_or_else(
                    || TaskSidebarMetadata {
                        missing: true,
                        ..TaskSidebarMetadata::default()
                    },
                    |task| {
                        if can_view_task(&viewer, task, &delegates) {
                            public_metadata(task)
                        } else {
                            TaskSidebarMetadata::default()
                        }
                    },
                );
                result.tasks.insert(key, metadata);
            }
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task() -> HubTaskRow {
        HubTaskRow {
            id: "task-1".to_string(),
            title: Some("Title".to_string()),
            status: Some("new".to_string()),
            assignee_full_name: Some("Assignee".to_string()),
            due_at: None,
            completed_at: None,
            reviewed_at: None,
            submitted_at: None,
            updated_at: None,
            created_at: None,
            assignee_user_id: 11,
            assignee_user_ids: vec![],
            created_by_user_id: 12,
            controller_user_id: 13,
            observer_user_ids: vec![14],
            department_id: None,
            visibility_scope: "private".to_string(),
        }
    }

    fn viewer(user_id: i64) -> ViewerSecurityContext {
        ViewerSecurityContext {
            user_id,
            role: "viewer".to_string(),
            use_custom_permissions: false,
            custom_permissions: HashSet::new(),
            department: None,
            department_roles: HashMap::new(),
        }
    }

    #[test]
    fn participant_acl_includes_scalar_assignee_and_related_users() {
        let delegates = HashMap::new();
        let row = task();
        assert!(can_view_task(&viewer(11), &row, &delegates));
        assert!(can_view_task(&viewer(12), &row, &delegates));
        assert!(can_view_task(&viewer(13), &row, &delegates));
        assert!(can_view_task(&viewer(14), &row, &delegates));
        assert!(!can_view_task(&viewer(15), &row, &delegates));
    }

    #[test]
    fn custom_manage_all_requires_custom_mode_and_delegate_must_be_active() {
        let row = task();
        let mut delegates = HashMap::new();
        delegates.insert(11, HashSet::from([15]));
        assert!(can_view_task(&viewer(15), &row, &delegates));
        let mut privileged = viewer(16);
        privileged
            .custom_permissions
            .insert("tasks.manage_all".to_string());
        assert!(!can_view_task(&privileged, &row, &delegates));
        privileged.use_custom_permissions = true;
        assert!(can_view_task(&privileged, &row, &delegates));
    }

    #[test]
    fn department_scopes_and_legacy_fallback_match_python_rules() {
        let mut row = task();
        row.department_id = Some("dept-target".to_string());
        row.visibility_scope = "department".to_string();
        let mut member = viewer(21);
        member
            .department_roles
            .insert("dept-target".to_string(), HashSet::from(["member".to_string()]));
        assert!(can_view_task(&member, &row, &HashMap::new()));
        row.visibility_scope = "department_managers".to_string();
        assert!(!can_view_task(&member, &row, &HashMap::new()));
        member
            .department_roles
            .insert("dept-target".to_string(), HashSet::from(["manager".to_string()]));
        assert!(can_view_task(&member, &row, &HashMap::new()));

        row.visibility_scope = "department".to_string();
        let fallback_id = department_id_from_name(Some("  Отдел   Продаж  ")).expect("fallback id");
        row.department_id = Some(fallback_id);
        let mut legacy = viewer(22);
        legacy.department = Some("отдел продаж".to_string());
        assert!(can_view_task(&legacy, &row, &HashMap::new()));
        legacy
            .department_roles
            .insert("dept-other".to_string(), HashSet::from(["member".to_string()]));
        assert!(!can_view_task(&legacy, &row, &HashMap::new()));
    }

    #[test]
    fn completed_at_uses_python_fallback_order_only_for_done() {
        let mut row = task();
        row.status = Some("done".to_string());
        row.completed_at = Some("invalid".to_string());
        row.reviewed_at = Some("2026-01-02 03:04:05".to_string());
        row.submitted_at = Some("2026-01-01T03:04:05Z".to_string());
        assert_eq!(completed_at(&row).as_deref(), Some("2026-01-02 03:04:05"));
        row.status = Some("new".to_string());
        assert_eq!(completed_at(&row), None);
    }
}
