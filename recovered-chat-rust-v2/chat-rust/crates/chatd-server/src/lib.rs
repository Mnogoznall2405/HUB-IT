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
