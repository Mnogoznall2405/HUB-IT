#![forbid(unsafe_code)]

use chatd_core::config::ChatdConfig;
use chatd_store::ChatStore;
use chatd_transport::{app, AppState};
use tokio::task::JoinHandle;
use tokio::time::Duration;

pub fn spawn_delivery_state_worker(
    state: &AppState,
    poll_interval: Duration,
    maintenance_interval: Duration,
) -> Option<JoinHandle<()>> {
    if !state.config.outbox_worker_enabled {
        return None;
    }
    let worker_store = state.store.clone()?;
    let worker_state = state.clone();
    Some(tokio::spawn(async move {
        let mut interval = tokio::time::interval(poll_interval);
        let mut maintenance = tokio::time::interval(maintenance_interval);
        loop {
            tokio::select! {
                _ = interval.tick() => {
                    match worker_store.prepare_due_delivery_state_jobs(100).await {
                        Ok(applications) => {
                            if !applications.is_empty() {
                                tracing::debug!(delivered = applications.len(), "delivery-state outbox batch applied");
                            }
                            for application in applications {
                                if !worker_state.schedule_prepared_delivery_metadata(&application) {
                                    if let Err(error) = worker_store
                                        .requeue_delivery_state_application(&application, "post-commit metadata scheduler full")
                                        .await
                                    {
                                        tracing::warn!(error = %error, message_id = %application.message_id, "delivery-state metadata requeue failed");
                                    }
                                }
                            }
                        }
                        Err(error) => {
                            tracing::warn!(error = %error, "delivery-state outbox poll failed");
                        }
                    }
                }
                _ = maintenance.tick() => {
                    match worker_store.recover_stale_delivery_state_jobs().await {
                        Ok(recovered) if recovered > 0 => {
                            tracing::warn!(recovered, "stale delivery-state outbox jobs recovered");
                        }
                        Ok(_) => {}
                        Err(error) => {
                            tracing::warn!(error = %error, "stale delivery-state recovery failed");
                        }
                    }
                }
            }
        }
    }))
}


async fn with_lab_group_push(store: ChatStore, config: &ChatdConfig) -> anyhow::Result<ChatStore> {
    let lane_flag = std::env::var_os("CHAT_RUST_LAB_DELIVERY_LANE");
    if let Some(value) = lane_flag.as_ref() {
        anyhow::ensure!(
            value.to_string_lossy() == "1",
            "CHAT_RUST_LAB_DELIVERY_LANE must be exactly 1 when set"
        );
    }
    let relay_flag = std::env::var_os("CHAT_RUST_LAB_PYTHON_RELAY");
    if let Some(value) = relay_flag.as_ref() {
        anyhow::ensure!(
            value.to_string_lossy() == "1",
            "CHAT_RUST_LAB_PYTHON_RELAY must be exactly 1 when set"
        );
    }
    anyhow::ensure!(
        relay_flag.is_none() || lane_flag.is_some(),
        "CHAT_RUST_LAB_PYTHON_RELAY requires CHAT_RUST_LAB_DELIVERY_LANE=1"
    );
    let Some(flag) = std::env::var_os("CHAT_RUST_LAB_GROUP_PUSH") else {
        anyhow::ensure!(
            lane_flag.is_none(),
            "CHAT_RUST_LAB_DELIVERY_LANE requires CHAT_RUST_LAB_GROUP_PUSH=1"
        );
        return Ok(store);
    };
    anyhow::ensure!(
        flag.to_string_lossy() == "1",
        "CHAT_RUST_LAB_GROUP_PUSH must be exactly 1 when set"
    );
    anyhow::ensure!(
        config.environment == chatd_core::config::Environment::Test,
        "group push experiment is only allowed in the test runtime"
    );
    let cwd = std::env::current_dir()?.canonicalize()?;
    let basename = cwd.file_name().and_then(|value| value.to_str()).unwrap_or("");
    anyhow::ensure!(
        basename.starts_with("group-ab-"),
        "group push experiment requires a group-ab-* working directory"
    );
    let expected = cwd.join("data/local_store.db");
    let canonical = expected.canonicalize()?;
    anyhow::ensure!(
        canonical == expected,
        "group push local store must not use symlinks or outside paths"
    );
    let store = store.with_group_push_preferences(&canonical).await?;
    let store = if lane_flag.is_some() {
        store.with_lab_delivery_lane()
    } else {
        store
    };
    Ok(if relay_flag.is_some() {
        store.with_lab_python_relay()
    } else {
        store
    })
}

pub async fn run() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .init();
    let config = ChatdConfig::from_env()?;
    let bind_addr = config.bind_addr;
    let store = if let Some(database_url) = config.database_url.as_deref() {
        match ChatStore::connect(database_url, config.database_max_connections).await {
            Ok(store) => {
                let store = store.with_internal_cidrs(config.auth_internal_cidrs.clone());
                let store = with_lab_group_push(store, &config).await?;
                tracing::info!(
                    schema = store.schema().as_str(),
                    "connected to chat postgres"
                );
                Some(store)
            }
            Err(error) => {
                if config.environment.is_production() {
                    return Err(error.into());
                }
                tracing::warn!(error = %error, "chat postgres unavailable; starting in not-ready mode");
                None
            }
        }
    } else {
        None
    };
    let state = AppState::new(config, store);
    let _delivery_state_worker =
        spawn_delivery_state_worker(&state, Duration::from_millis(250), Duration::from_secs(5));
    let listener = tokio::net::TcpListener::bind(bind_addr).await?;
    tracing::info!(%bind_addr, "chatd listening");
    axum::serve(listener, app(state))
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
    tracing::info!("shutdown signal received");
}
