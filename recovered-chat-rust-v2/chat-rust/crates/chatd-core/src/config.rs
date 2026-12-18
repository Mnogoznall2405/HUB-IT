use std::env;
use std::net::SocketAddr;

use thiserror::Error;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Environment {
    Development,
    Test,
    Production,
}

impl Environment {
    pub fn parse(raw: &str) -> Result<Self, ConfigError> {
        let normalized = raw.trim().to_ascii_lowercase();
        match normalized.as_str() {
            "development" | "dev" | "local" => Ok(Self::Development),
            "test" | "testing" => Ok(Self::Test),
            "production" | "prod" => Ok(Self::Production),
            _ => Err(ConfigError::UnknownEnvironment(raw.to_string())),
        }
    }

    pub fn is_production(self) -> bool {
        matches!(self, Self::Production)
    }
}

#[derive(Debug, Clone)]
pub struct ChatdConfig {
    pub environment: Environment,
    pub bind_addr: SocketAddr,
    pub database_url: Option<String>,
    pub database_max_connections: u32,
    pub jwt_secret_keys: Vec<String>,
    pub auth_cookie_name: String,
    pub auth_internal_cidrs: Vec<String>,
    pub dev_auth_enabled: bool,
    pub single_node_write_enabled: bool,
    pub outbox_worker_enabled: bool,
    pub write_send_permits: usize,
    pub write_send_acquire_timeout_ms: usize,
    pub write_lane_mutex_enabled: bool,
    pub max_connections_per_user: usize,
    pub max_total_connections: usize,
    pub outbound_queue_capacity: usize,
    pub ws_durable_dedupe_size: usize,
    pub ws_ticket_ttl_seconds: usize,
    pub ws_auth_grace_seconds: usize,
    pub ws_auth_proof_window_seconds: usize,
    pub ws_session_revalidate_seconds: usize,
    pub ws_commands_per_second: usize,
    pub ws_command_burst: usize,
    pub ws_rate_limit_max_violations: usize,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ConfigError {
    #[error("invalid listen address `{0}`")]
    InvalidListenAddress(String),
    #[error("unknown APP_ENV/ENVIRONMENT `{0}`; use development, test or production")]
    UnknownEnvironment(String),
    #[error("production config requires CHAT_RUST_DATABASE_URL")]
    MissingProductionDatabaseUrl,
    #[error("production config requires CHAT_RUST_JWT_SECRET_KEYS or CHAT_RUST_JWT_SECRET_KEY")]
    MissingProductionJwtKeys,
    #[error("development auth adapter must never be enabled in production")]
    DevAuthEnabledInProduction,
    #[error("queue and connection limits must be non-zero")]
    ZeroLimit,
}

fn flag_value(value: Option<String>) -> bool {
    value
        .map(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(false)
}

fn usize_value(value: Option<String>, default: usize) -> usize {
    value
        .and_then(|value| value.trim().parse::<usize>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(default)
}

fn usize_value_clamped(
    value: Option<String>,
    default: usize,
    minimum: usize,
    maximum: usize,
) -> usize {
    usize_value(value, default).clamp(minimum, maximum)
}

impl ChatdConfig {
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_vars(|name| env::var(name).ok())
    }

    pub fn from_vars(get: impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        let environment_raw = get("APP_ENV")
            .or_else(|| get("ENVIRONMENT"))
            .unwrap_or_else(|| "development".to_string());
        let environment = Environment::parse(&environment_raw)?;
        let bind_raw = get("CHAT_RUST_BIND").unwrap_or_else(|| "127.0.0.1:8022".to_string());
        let bind_addr = bind_raw
            .parse::<SocketAddr>()
            .map_err(|_| ConfigError::InvalidListenAddress(bind_raw.clone()))?;
        let database_url = get("CHAT_RUST_DATABASE_URL").filter(|value| !value.trim().is_empty());
        let dev_auth_enabled = flag_value(get("CHAT_RUST_DEV_AUTH"));
        if environment.is_production() && dev_auth_enabled {
            return Err(ConfigError::DevAuthEnabledInProduction);
        }
        if environment.is_production() && database_url.is_none() {
            return Err(ConfigError::MissingProductionDatabaseUrl);
        }
        let parse_key_ring = |value: Option<String>| {
            value
                .map(|value| {
                    value
                        .split(',')
                        .map(str::trim)
                        .filter(|item| !item.is_empty())
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                })
                .filter(|values| !values.is_empty())
        };
        let jwt_secret_keys = parse_key_ring(get("CHAT_RUST_JWT_SECRET_KEYS"))
            .or_else(|| parse_key_ring(get("JWT_SECRET_KEYS")))
            .or_else(|| {
                get("CHAT_RUST_JWT_SECRET_KEY")
                    .or_else(|| get("JWT_SECRET_KEY"))
                    .map(|value| {
                        let mut keys = vec![value];
                        keys.extend(
                            parse_key_ring(get("CHAT_RUST_JWT_PREVIOUS_SECRET_KEYS"))
                                .or_else(|| parse_key_ring(get("JWT_PREVIOUS_SECRET_KEYS")))
                                .unwrap_or_default(),
                        );
                        keys
                    })
            })
            .unwrap_or_default();
        let auth_cookie_name = get("CHAT_RUST_AUTH_COOKIE_NAME")
            .or_else(|| get("AUTH_COOKIE_NAME"))
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "itinvent_access_token".to_string());
        let auth_internal_cidrs = get("CHAT_RUST_AUTH_2FA_INTERNAL_CIDRS")
            .or_else(|| get("AUTH_2FA_INTERNAL_CIDRS"))
            .map(|value| {
                value
                    .split(',')
                    .map(str::trim)
                    .filter(|item| !item.is_empty())
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .filter(|values| !values.is_empty())
            .unwrap_or_else(|| vec!["10.0.0.0/8".to_string()]);
        if environment.is_production() && jwt_secret_keys.is_empty() {
            return Err(ConfigError::MissingProductionJwtKeys);
        }
        let database_max_connections = usize_value(get("CHAT_RUST_DB_MAX_CONNECTIONS"), 5) as u32;
        let single_node_write_enabled = flag_value(get("CHAT_RUST_SINGLE_NODE_WRITE"));
        let outbox_worker_enabled = get("CHAT_RUST_OUTBOX_WORKER")
            .map(|value| flag_value(Some(value)))
            .unwrap_or(!environment.is_production());
        let write_send_permits = usize_value_clamped(
            get("CHAT_RUST_WRITE_SEND_PERMITS"),
            (database_max_connections as usize / 2).max(1),
            1,
            256,
        );
        let write_send_acquire_timeout_ms = usize_value_clamped(
            get("CHAT_RUST_WRITE_SEND_ACQUIRE_TIMEOUT_MS"),
            2_000,
            100,
            10_000,
        );
        let max_connections_per_user = usize_value(get("CHAT_RUST_MAX_CONNECTIONS_PER_USER"), 4);
        let max_total_connections = usize_value(get("CHAT_RUST_MAX_TOTAL_CONNECTIONS"), 10_000);
        let outbound_queue_capacity = usize_value(get("CHAT_RUST_OUTBOUND_QUEUE_CAPACITY"), 256);
        let ws_durable_dedupe_size = usize_value(
            get("CHAT_RUST_WS_DURABLE_DEDUPE_SIZE").or_else(|| get("CHAT_WS_DURABLE_DEDUPE_SIZE")),
            512,
        );
        let ws_ticket_ttl_seconds = usize_value_clamped(
            get("CHAT_RUST_WS_TICKET_TTL_SEC").or_else(|| get("CHAT_WS_TICKET_TTL_SEC")),
            300,
            60,
            3600,
        );
        let ws_auth_grace_seconds = usize_value_clamped(
            get("CHAT_RUST_WS_AUTH_GRACE_SEC").or_else(|| get("CHAT_WS_AUTH_GRACE_SEC")),
            120,
            15,
            3600,
        );
        let ws_auth_proof_window_seconds = usize_value_clamped(
            get("CHAT_RUST_WS_AUTH_PROOF_WINDOW_SEC")
                .or_else(|| get("CHAT_WS_AUTH_PROOF_WINDOW_SEC")),
            900,
            60,
            3600,
        );
        let ws_session_revalidate_seconds = usize_value_clamped(
            get("CHAT_RUST_WS_SESSION_REVALIDATE_SEC")
                .or_else(|| get("CHAT_WS_SESSION_REVALIDATE_SEC")),
            60,
            5,
            3600,
        );
        let ws_commands_per_second = usize_value_clamped(
            get("CHAT_RUST_WS_COMMANDS_PER_SEC").or_else(|| get("CHAT_WS_COMMANDS_PER_SEC")),
            20,
            1,
            1000,
        );
        let ws_command_burst = usize_value_clamped(
            get("CHAT_RUST_WS_COMMAND_BURST").or_else(|| get("CHAT_WS_COMMAND_BURST")),
            40,
            1,
            5000,
        );
        let ws_rate_limit_max_violations = usize_value_clamped(
            get("CHAT_RUST_WS_RATE_LIMIT_MAX_VIOLATIONS")
                .or_else(|| get("CHAT_WS_RATE_LIMIT_MAX_VIOLATIONS")),
            3,
            1,
            20,
        );
        if database_max_connections == 0
            || max_connections_per_user == 0
            || max_total_connections == 0
            || outbound_queue_capacity == 0
        {
            return Err(ConfigError::ZeroLimit);
        }
        Ok(Self {
            environment,
            bind_addr,
            database_url,
            database_max_connections,
            jwt_secret_keys,
            auth_cookie_name,
            auth_internal_cidrs,
            dev_auth_enabled,
            single_node_write_enabled,
            outbox_worker_enabled,
            write_send_permits,
            write_send_acquire_timeout_ms,
            write_lane_mutex_enabled: true,
            max_connections_per_user,
            max_total_connections,
            outbound_queue_capacity,
            ws_durable_dedupe_size,
            ws_ticket_ttl_seconds,
            ws_auth_grace_seconds,
            ws_auth_proof_window_seconds,
            ws_session_revalidate_seconds,
            ws_commands_per_second,
            ws_command_burst,
            ws_rate_limit_max_violations,
        })
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn vars(entries: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let values: HashMap<String, String> = entries
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect();
        move |name| values.get(name).cloned()
    }

    #[test]
    fn production_rejects_dev_auth_flag() {
        let config = ChatdConfig::from_vars(vars(&[
            ("APP_ENV", "production"),
            ("CHAT_RUST_DEV_AUTH", "1"),
            ("CHAT_RUST_DATABASE_URL", "postgres://example.invalid/hubit"),
        ]));
        assert!(matches!(
            config,
            Err(ConfigError::DevAuthEnabledInProduction)
        ));
    }

    #[test]
    fn production_requires_database_url() {
        let config = ChatdConfig::from_vars(vars(&[("APP_ENV", "production")]));
        assert!(matches!(
            config,
            Err(ConfigError::MissingProductionDatabaseUrl)
        ));
    }

    #[test]
    fn unknown_environment_fails_closed() {
        let config = ChatdConfig::from_vars(vars(&[("APP_ENV", "prodction")]));
        assert!(
            matches!(config, Err(ConfigError::UnknownEnvironment(ref value)) if value == "prodction")
        );
    }

    #[test]
    fn python_database_url_is_not_an_ambient_fallback() {
        let config = ChatdConfig::from_vars(vars(&[
            ("APP_ENV", "production"),
            (
                "CHAT_DATABASE_URL",
                "postgresql+psycopg://example.invalid/hubit",
            ),
        ]));
        assert!(matches!(
            config,
            Err(ConfigError::MissingProductionDatabaseUrl)
        ));
    }

    #[test]
    fn python_jwt_key_ring_is_accepted_with_chat_override_precedence() {
        let python_only = ChatdConfig::from_vars(vars(&[
            ("APP_ENV", "test"),
            ("JWT_SECRET_KEYS", "current,rotating"),
        ]))
        .expect("python key ring accepted");
        assert_eq!(python_only.jwt_secret_keys, vec!["current", "rotating"]);

        let override_keys = ChatdConfig::from_vars(vars(&[
            ("APP_ENV", "test"),
            ("JWT_SECRET_KEYS", "python-current"),
            ("CHAT_RUST_JWT_SECRET_KEYS", "rust-current"),
        ]))
        .expect("chat override accepted");
        assert_eq!(override_keys.jwt_secret_keys, vec!["rust-current"]);
    }

    #[test]
    fn previous_keys_apply_only_in_single_key_mode() {
        let plural = ChatdConfig::from_vars(vars(&[
            ("APP_ENV", "test"),
            ("JWT_SECRET_KEYS", "current,rotating"),
            ("JWT_PREVIOUS_SECRET_KEYS", "retired"),
        ]))
        .expect("plural key ring accepted");
        assert_eq!(plural.jwt_secret_keys, vec!["current", "rotating"]);

        let single = ChatdConfig::from_vars(vars(&[
            ("APP_ENV", "test"),
            ("JWT_SECRET_KEY", "current"),
            ("JWT_PREVIOUS_SECRET_KEYS", "rotating,retired"),
        ]))
        .expect("single key fallback accepted");
        assert_eq!(
            single.jwt_secret_keys,
            vec!["current", "rotating", "retired"]
        );
    }

    #[test]
    fn production_single_node_write_gate_defaults_disabled_and_write_budget_follows_pool() {
        let production = ChatdConfig::from_vars(vars(&[
            ("APP_ENV", "production"),
            ("CHAT_RUST_DATABASE_URL", "postgres://example.invalid/hubit"),
            ("CHAT_RUST_JWT_SECRET_KEYS", "current"),
            ("CHAT_RUST_DB_MAX_CONNECTIONS", "5"),
        ]))
        .expect("production config accepted");
        assert!(!production.single_node_write_enabled);
        assert!(!production.outbox_worker_enabled);
        assert_eq!(production.write_send_permits, 2);
        assert_eq!(production.write_send_acquire_timeout_ms, 2_000);
        assert!(production.write_lane_mutex_enabled);

        let explicitly_enabled = ChatdConfig::from_vars(vars(&[
            ("APP_ENV", "production"),
            ("CHAT_RUST_DATABASE_URL", "postgres://example.invalid/hubit"),
            ("CHAT_RUST_JWT_SECRET_KEYS", "current"),
            ("CHAT_RUST_SINGLE_NODE_WRITE", "1"),
            ("CHAT_RUST_WRITE_SEND_PERMITS", "7"),
            ("CHAT_RUST_WRITE_SEND_ACQUIRE_TIMEOUT_MS", "750"),
        ]))
        .expect("explicit single-node write config accepted");
        assert!(explicitly_enabled.single_node_write_enabled);
        assert!(!explicitly_enabled.outbox_worker_enabled);
        assert_eq!(explicitly_enabled.write_send_permits, 7);
        assert_eq!(explicitly_enabled.write_send_acquire_timeout_ms, 750);

        let worker_enabled = ChatdConfig::from_vars(vars(&[
            ("APP_ENV", "production"),
            ("CHAT_RUST_DATABASE_URL", "postgres://example.invalid/hubit"),
            ("CHAT_RUST_JWT_SECRET_KEYS", "current"),
            ("CHAT_RUST_OUTBOX_WORKER", "1"),
        ]))
        .expect("explicit outbox worker config accepted");
        assert!(worker_enabled.outbox_worker_enabled);
    }

    #[test]
    fn internal_cidrs_use_python_compatible_default_and_override_precedence() {
        let default =
            ChatdConfig::from_vars(vars(&[("APP_ENV", "test")])).expect("default config accepted");
        assert_eq!(default.auth_internal_cidrs, vec!["10.0.0.0/8"]);

        let python = ChatdConfig::from_vars(vars(&[
            ("APP_ENV", "test"),
            ("AUTH_2FA_INTERNAL_CIDRS", "192.168.0.0/16,fd00::/8"),
        ]))
        .expect("python internal cidrs accepted");
        assert_eq!(
            python.auth_internal_cidrs,
            vec!["192.168.0.0/16", "fd00::/8"]
        );

        let rust = ChatdConfig::from_vars(vars(&[
            ("APP_ENV", "test"),
            ("AUTH_2FA_INTERNAL_CIDRS", "192.168.0.0/16"),
            ("CHAT_RUST_AUTH_2FA_INTERNAL_CIDRS", "172.16.0.0/12"),
        ]))
        .expect("rust internal cidrs accepted");
        assert_eq!(rust.auth_internal_cidrs, vec!["172.16.0.0/12"]);
    }
}
