use std::env;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};

use anyhow::{bail, ensure};

fn enabled(value: Option<String>) -> bool {
    value
        .map(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(false)
}

fn valid_test_database_url(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("postgresql://") else {
        return false;
    };
    if rest.contains('?') || rest.contains('#') {
        return false;
    }
    let Some((authority, database)) = rest.split_once('/') else {
        return false;
    };
    if database != "hubit_chat_rust_test" {
        return false;
    }
    let Some((user_info, host)) = authority.split_once('@') else {
        return false;
    };
    if user_info.is_empty() || host.contains('@') {
        return false;
    }
    host.parse::<SocketAddr>().is_ok_and(|addr| {
        addr.ip() == IpAddr::V4(Ipv4Addr::LOCALHOST) && addr.port() >= 49152
    })
}

#[tokio::main(flavor = "multi_thread", worker_threads = 4)]
async fn main() -> anyhow::Result<()> {
    ensure!(
        env::args_os().count() == 1,
        "chatd-server experiment does not accept command-line endpoints or arguments"
    );
    ensure!(
        env::var("APP_ENV").as_deref() == Ok("test"),
        "APP_ENV must be exactly test"
    );

    let bind_raw =
        env::var("CHAT_RUST_BIND").map_err(|_| anyhow::anyhow!("CHAT_RUST_BIND is required"))?;
    let bind_addr = bind_raw
        .parse::<SocketAddr>()
        .map_err(|_| anyhow::anyhow!("CHAT_RUST_BIND must be a socket address"))?;
    ensure!(
        bind_addr.ip() == IpAddr::V4(Ipv4Addr::LOCALHOST) && bind_addr.port() >= 49152,
        "CHAT_RUST_BIND must use 127.0.0.1 and an ephemeral port"
    );

    let database_url = env::var("CHAT_RUST_DATABASE_URL")
        .map_err(|_| anyhow::anyhow!("CHAT_RUST_DATABASE_URL is required"))?;
    ensure!(
        valid_test_database_url(&database_url),
        "CHAT_RUST_DATABASE_URL must be an isolated local postgresql URL for hubit_chat_rust_test without options"
    );
    if enabled(env::var("CHAT_RUST_DEV_AUTH").ok()) {
        bail!("CHAT_RUST_DEV_AUTH must not be enabled");
    }

    chatd_server::run().await
}
