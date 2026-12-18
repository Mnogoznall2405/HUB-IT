#![forbid(unsafe_code)]

use std::net::SocketAddr;
use std::time::{Duration, Instant};

use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
use chatd_core::config::{ChatdConfig, Environment};
use chatd_store::ChatStore;
use chatd_transport::{app, AppState};
use serde_json::{json, Value};
use tower::ServiceExt;

const USER_ID: i32 = 970_001;
const PEER_ID: i32 = 970_002;
const HOT_CONVERSATION: &str = "bench-order-hot";
const SPREAD_PREFIX: &str = "bench-order-spread-";
const WORKERS: usize = 10;
const OPS_PER_WORKER_PER_ROUND: usize = 4;
const ROUNDS: usize = 3;
const WRITE_PERMITS: usize = 5;
const DB_POOL_SIZE: u32 = 10;

#[tokio::main(flavor = "multi_thread", worker_threads = 8)]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("SEND_ORDERING_BENCH_ERROR:{error}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let url = std::env::var("CHAT_RUST_TEST_DATABASE_URL")
        .map_err(|_| "CHAT_RUST_TEST_DATABASE_URL is required".to_string())?;
    if !url.contains("hubit_chat_rust_test") {
        return Err("refusing non-isolated database URL".to_string());
    }
    let store = ChatStore::connect(&url, DB_POOL_SIZE)
        .await
        .map_err(|error| format!("connect isolated store: {error}"))?;
    let pool = sqlx::PgPool::connect(&url)
        .await
        .map_err(|error| format!("connect fixture pool: {error}"))?;
    reset_fixture(&pool).await?;

    let write_lane_mutex_enabled = env_flag("CHAT_RUST_BENCH_WRITE_MUTEX", true);
    let mixed_traffic_enabled = env_flag("CHAT_RUST_BENCH_MIXED_TRAFFIC", false);
    let state = AppState::new(
        benchmark_config(url.clone(), write_lane_mutex_enabled),
        Some(store),
    );
    if !write_lane_mutex_enabled {
        for conversation_id in fixture_conversation_ids() {
            state.strict_preseeded_ordering_lane_for_benchmark(&conversation_id, 1);
        }
    }
    warm_up(&state).await?;

    let mut hot_samples = Vec::new();
    let mut spread_samples = Vec::new();
    let mut mixed_hot_samples = Vec::new();
    let mut mixed_spread_samples = Vec::new();
    let mut mixed_all_samples = Vec::new();
    let mut hot_wall = Duration::ZERO;
    let mut spread_wall = Duration::ZERO;
    let mut mixed_wall = Duration::ZERO;
    let mut stage_metrics_by_wave = Vec::new();
    state.write_metrics.reset();
    for round in 0..ROUNDS {
        state.write_metrics.reset();
        let hot = run_wave(&state, WaveKind::Hot, round).await;
        stage_metrics_by_wave.push(json!({
            "round": round,
            "variant": "hot_conversation",
            "stages": state.write_metrics.snapshot(),
        }));
        hot_wall += hot.wall;
        hot_samples.extend(hot.samples);
        state.write_metrics.reset();
        let spread = run_wave(&state, WaveKind::Spread, round).await;
        stage_metrics_by_wave.push(json!({
            "round": round,
            "variant": "spread_conversations",
            "stages": state.write_metrics.snapshot(),
        }));
        spread_wall += spread.wall;
        spread_samples.extend(spread.samples);
        if mixed_traffic_enabled {
            state.write_metrics.reset();
            let mixed = run_mixed_wave(&state, round).await;
            stage_metrics_by_wave.push(json!({
                "round": round,
                "variant": "mixed_hot_and_spread_conversations",
                "stages": state.write_metrics.snapshot(),
            }));
            mixed_wall += mixed.wall;
            mixed_hot_samples.extend(mixed.hot_samples);
            mixed_spread_samples.extend(mixed.spread_samples);
            mixed_all_samples.extend(mixed.all_samples);
        }
    }

    let database_invariants = validate_fixture_invariants(&pool).await?;

    let mut output = json!({
        "schema_version": 1,
        "database": "hubit_chat_rust_test isolated PostgreSQL",
        "target": {
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "path": "in-process axum HTTP boundary; no TCP/TLS cost",
        },
        "workload": {
            "workers": WORKERS,
            "ops_per_worker_per_round": OPS_PER_WORKER_PER_ROUND,
            "rounds": ROUNDS,
            "samples_per_variant": WORKERS * OPS_PER_WORKER_PER_ROUND * ROUNDS,
            "write_send_permits": WRITE_PERMITS,
            "db_pool_size": DB_POOL_SIZE,
            "message_body_bytes": 64,
            "variants_interleaved": "hot then spread per round; optional mixed wave after both",
            "write_lane_mutex_enabled": write_lane_mutex_enabled,
            "mixed_traffic_enabled": mixed_traffic_enabled,
        },
        "hot_conversation": summarize(&hot_samples, hot_wall),
        "spread_conversations": summarize(&spread_samples, spread_wall),
        "database_invariants": database_invariants,
        "stage_metrics_by_wave": stage_metrics_by_wave,
        "raw_samples": {
            "hot_conversation": raw_samples(&hot_samples),
            "spread_conversations": raw_samples(&spread_samples),
            "mixed": raw_samples(&mixed_all_samples),
        },
        "limitations": [
            "single isolated PostgreSQL instance on the same Windows host",
            "p99 is indicative only at 120 samples per variant",
            "no subscriber sockets are connected; critical ordering/enqueue path is included, recipient socket write cost is not",
            "absolute values are a baseline for future durable scanner comparison, not production throughput"
        ]
    });
    if mixed_traffic_enabled {
        output["mixed_traffic"] = json!({
            "combined": summarize(&mixed_all_samples, mixed_wall),
            "hot_within_mixed": summarize(&mixed_hot_samples, mixed_wall),
            "spread_within_mixed": summarize(&mixed_spread_samples, mixed_wall),
            "note": "stage metrics for this wave are combined across hot and spread traffic; per-target breakdown is request latency only",
        });
    }
    println!("{output}");
    if output["hot_conversation"]["errors"].as_u64() != Some(0)
        || output["spread_conversations"]["errors"].as_u64() != Some(0)
    {
        return Err("benchmark completed with HTTP errors".to_string());
    }
    Ok(())
}

fn env_flag(name: &str, default: bool) -> bool {
    let Some(value) = std::env::var(name).ok() else {
        return default;
    };
    match value.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => true,
        "0" | "false" | "no" | "off" => false,
        _ => default,
    }
}

fn fixture_conversation_ids() -> Vec<String> {
    let mut ids = vec![HOT_CONVERSATION.to_string()];
    ids.extend((0..WORKERS).map(|worker| format!("{SPREAD_PREFIX}{worker}")));
    ids
}

fn benchmark_config(database_url: String, write_lane_mutex_enabled: bool) -> ChatdConfig {
    ChatdConfig {
        environment: Environment::Test,
        bind_addr: SocketAddr::from(([127, 0, 0, 1], 8022)),
        database_url: Some(database_url),
        database_max_connections: DB_POOL_SIZE,
        jwt_secret_keys: Vec::new(),
        auth_cookie_name: "itinvent_access_token".to_string(),
        auth_internal_cidrs: vec!["10.0.0.0/8".to_string()],
        dev_auth_enabled: true,
        single_node_write_enabled: false,
        outbox_worker_enabled: true,
        write_send_permits: WRITE_PERMITS,
        write_send_acquire_timeout_ms: 10_000,
        write_lane_mutex_enabled,
        max_connections_per_user: 4,
        max_total_connections: 128,
        outbound_queue_capacity: 256,
        ws_durable_dedupe_size: 512,
        ws_ticket_ttl_seconds: 300,
        ws_auth_grace_seconds: 120,
        ws_auth_proof_window_seconds: 900,
        ws_session_revalidate_seconds: 60,
        ws_commands_per_second: 100,
        ws_command_burst: 200,
        ws_rate_limit_max_violations: 3,
    }
}

async fn reset_fixture(pool: &sqlx::PgPool) -> Result<(), String> {
    for query in [
        "DELETE FROM chat.chat_event_outbox WHERE conversation_id='bench-order-hot' OR conversation_id LIKE 'bench-order-spread-%'",
        "DELETE FROM chat.chat_conversation_user_state WHERE conversation_id='bench-order-hot' OR conversation_id LIKE 'bench-order-spread-%'",
        "DELETE FROM chat.chat_members WHERE conversation_id='bench-order-hot' OR conversation_id LIKE 'bench-order-spread-%'",
        "DELETE FROM chat.chat_messages WHERE conversation_id='bench-order-hot' OR conversation_id LIKE 'bench-order-spread-%'",
        "DELETE FROM chat.chat_conversations WHERE id='bench-order-hot' OR id LIKE 'bench-order-spread-%'",
        "DELETE FROM app.users WHERE id IN (970001,970002)",
    ] {
        sqlx::query(query)
            .execute(pool)
            .await
            .map_err(|error| format!("cleanup benchmark fixture: {error}"))?;
    }
    for (id, username, full_name) in [
        (USER_ID, "bench-order-user", "Bench Order User"),
        (PEER_ID, "bench-order-peer", "Bench Order Peer"),
    ] {
        sqlx::query(
            "INSERT INTO app.users (id,username,email,full_name,is_active,role,use_custom_permissions,custom_permissions_json,auth_source,mailbox_password_enc,password_hash,password_salt,created_at,updated_at,totp_secret_enc,is_2fa_enabled) \
             VALUES ($1,$2,$3,$4,true,'viewer',false,'[]','local','','','',now(),now(),'',false)",
        )
        .bind(id)
        .bind(username)
        .bind(format!("{username}@example.test"))
        .bind(full_name)
        .execute(pool)
        .await
        .map_err(|error| format!("seed benchmark user {id}: {error}"))?;
    }
    let conversation_ids = fixture_conversation_ids();
    for conversation_id in conversation_ids {
        sqlx::query(
            "INSERT INTO chat.chat_conversations (id,kind,title,created_by_user_id,created_at,updated_at,last_message_id,last_message_at,is_archived,last_message_seq) \
             VALUES ($1,'direct',NULL,$2,now(),now(),NULL,NULL,false,0)",
        )
        .bind(&conversation_id)
        .bind(USER_ID)
        .execute(pool)
        .await
        .map_err(|error| format!("seed benchmark conversation {conversation_id}: {error}"))?;
        for user_id in [USER_ID, PEER_ID] {
            sqlx::query(
                "INSERT INTO chat.chat_members (conversation_id,user_id,member_role,joined_at,left_at) VALUES ($1,$2,'member',now(),NULL)",
            )
            .bind(&conversation_id)
            .bind(user_id)
            .execute(pool)
            .await
            .map_err(|error| format!("seed benchmark member {conversation_id}/{user_id}: {error}"))?;
        }
    }
    Ok(())
}

async fn warm_up(state: &AppState) -> Result<(), String> {
    for index in 0..WORKERS {
        let status = post_message(
            state,
            HOT_CONVERSATION,
            &format!("bench-warmup-{index}"),
            "warmup",
        )
        .await?;
        if status != StatusCode::OK {
            return Err(format!("warmup failed with {status}"));
        }
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    Ok(())
}

#[derive(Clone, Copy)]
enum WaveKind {
    Hot,
    Spread,
}

struct WaveResult {
    wall: Duration,
    samples: Vec<Sample>,
}

#[derive(Clone, Copy)]
struct Sample {
    round: usize,
    worker: usize,
    operation: usize,
    wave: &'static str,
    target: &'static str,
    elapsed_ms: f64,
    status: u16,
}

async fn run_wave(state: &AppState, kind: WaveKind, round: usize) -> WaveResult {
    let started = Instant::now();
    let mut handles = Vec::new();
    for worker in 0..WORKERS {
        let state = state.clone();
        handles.push(tokio::spawn(async move {
            let mut samples = Vec::new();
            for operation in 0..OPS_PER_WORKER_PER_ROUND {
                let conversation_id = match kind {
                    WaveKind::Hot => HOT_CONVERSATION.to_string(),
                    WaveKind::Spread => format!("{SPREAD_PREFIX}{worker}"),
                };
                let client_id = format!(
                    "bench-{}-{round}-{worker}-{operation}",
                    match kind {
                        WaveKind::Hot => "hot",
                        WaveKind::Spread => "spread",
                    }
                );
                let body = format!("benchmark message {}", "x".repeat(56));
                let started = Instant::now();
                let status = post_message(&state, &conversation_id, &client_id, &body)
                    .await
                    .map(|status| status.as_u16())
                    .unwrap_or(599);
                samples.push(Sample {
                    round,
                    worker,
                    operation,
                    wave: match kind {
                        WaveKind::Hot => "pure_hot",
                        WaveKind::Spread => "pure_spread",
                    },
                    target: match kind {
                        WaveKind::Hot => "hot",
                        WaveKind::Spread => "spread",
                    },
                    elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
                    status,
                });
            }
            samples
        }));
    }
    let mut samples = Vec::new();
    for handle in handles {
        samples.extend(handle.await.expect("benchmark worker panicked"));
    }
    let wall = started.elapsed();
    tokio::time::sleep(Duration::from_millis(200)).await;
    WaveResult { wall, samples }
}

struct MixedWaveResult {
    wall: Duration,
    hot_samples: Vec<Sample>,
    spread_samples: Vec<Sample>,
    all_samples: Vec<Sample>,
}

async fn run_mixed_wave(state: &AppState, round: usize) -> MixedWaveResult {
    let started = Instant::now();
    let mut handles = Vec::new();
    for worker in 0..WORKERS {
        let state = state.clone();
        handles.push(tokio::spawn(async move {
            let mut hot_samples = Vec::new();
            let mut spread_samples = Vec::new();
            for operation in 0..OPS_PER_WORKER_PER_ROUND {
                let hot_operation = operation % 2 == 0;
                let conversation_id = if hot_operation {
                    HOT_CONVERSATION.to_string()
                } else {
                    format!("{SPREAD_PREFIX}{worker}")
                };
                let client_id = format!(
                    "bench-mixed-{round}-{worker}-{operation}-{}",
                    if hot_operation { "hot" } else { "spread" }
                );
                let body = format!("benchmark message {}", "x".repeat(56));
                let started = Instant::now();
                let status = post_message(&state, &conversation_id, &client_id, &body)
                    .await
                    .map(|status| status.as_u16())
                    .unwrap_or(599);
                let sample = Sample {
                    round,
                    worker,
                    operation,
                    wave: "mixed",
                    target: if hot_operation { "hot" } else { "spread" },
                    elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
                    status,
                };
                if hot_operation {
                    hot_samples.push(sample);
                } else {
                    spread_samples.push(sample);
                }
            }
            (hot_samples, spread_samples)
        }));
    }
    let mut hot_samples = Vec::new();
    let mut spread_samples = Vec::new();
    let mut all_samples = Vec::new();
    for handle in handles {
        let (worker_hot, worker_spread) = handle.await.expect("mixed benchmark worker panicked");
        for sample in worker_hot.iter().chain(worker_spread.iter()) {
            all_samples.push(Sample { ..*sample });
        }
        hot_samples.extend(worker_hot);
        spread_samples.extend(worker_spread);
    }
    let wall = started.elapsed();
    tokio::time::sleep(Duration::from_millis(200)).await;
    MixedWaveResult {
        wall,
        hot_samples,
        spread_samples,
        all_samples,
    }
}

async fn post_message(
    state: &AppState,
    conversation_id: &str,
    client_message_id: &str,
    body: &str,
) -> Result<StatusCode, String> {
    let response = app(state.clone())
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/api/v1/chat/conversations/{conversation_id}/messages"
                ))
                .method("POST")
                .header("content-type", "application/json")
                .header("x-chat-user-id", USER_ID.to_string())
                .body(Body::from(
                    json!({
                        "body": body,
                        "body_format": "plain",
                        "kind": "text",
                        "client_message_id": client_message_id,
                    })
                    .to_string(),
                ))
                .map_err(|error| format!("build benchmark request: {error}"))?,
        )
        .await
        .map_err(|error| format!("benchmark request failed: {error}"))?;
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .map_err(|error| format!("read benchmark response: {error}"))?;
    if status != StatusCode::OK {
        let body: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(null));
        return Err(format!("HTTP {status}: {body}"));
    }
    Ok(status)
}

async fn validate_fixture_invariants(pool: &sqlx::PgPool) -> Result<Value, String> {
    let mixed_traffic_enabled = env_flag("CHAT_RUST_BENCH_MIXED_TRAFFIC", false);
    let mixed_ops_per_worker_round = OPS_PER_WORKER_PER_ROUND.div_ceil(2);
    let mixed_hot_total = if mixed_traffic_enabled {
        WORKERS * mixed_ops_per_worker_round * ROUNDS
    } else {
        0
    };
    let mixed_spread_per_conversation = if mixed_traffic_enabled {
        mixed_ops_per_worker_round * ROUNDS
    } else {
        0
    };
    let hot = sqlx::query_as::<_, (i64, i64, i64, i64, i64)>(
        "SELECT count(*), min(conversation_seq), max(conversation_seq), count(DISTINCT conversation_seq), count(DISTINCT client_message_id) \
         FROM chat.chat_messages WHERE conversation_id=$1",
    )
    .bind(HOT_CONVERSATION)
    .fetch_one(pool)
    .await
    .map_err(|error| format!("load hot benchmark invariant counts: {error}"))?;
    let expected_hot =
        (WORKERS + WORKERS * OPS_PER_WORKER_PER_ROUND * ROUNDS + mixed_hot_total) as i64;
    if hot != (expected_hot, 1, expected_hot, expected_hot, expected_hot) {
        return Err(format!("hot conversation invariant failed: {hot:?}"));
    }

    let expected_spread =
        (OPS_PER_WORKER_PER_ROUND * ROUNDS + mixed_spread_per_conversation) as i64;
    for worker in 0..WORKERS {
        let conversation_id = format!("{SPREAD_PREFIX}{worker}");
        let spread = sqlx::query_as::<_, (i64, i64, i64, i64, i64)>(
            "SELECT count(*), min(conversation_seq), max(conversation_seq), count(DISTINCT conversation_seq), count(DISTINCT client_message_id) \
             FROM chat.chat_messages WHERE conversation_id=$1",
        )
        .bind(&conversation_id)
        .fetch_one(pool)
        .await
        .map_err(|error| format!("load spread benchmark invariant counts: {error}"))?;
        if spread
            != (
                expected_spread,
                1,
                expected_spread,
                expected_spread,
                expected_spread,
            )
        {
            return Err(format!(
                "spread conversation invariant failed for {conversation_id}: {spread:?}"
            ));
        }
    }

    let gap_count = sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM (\
         SELECT conversation_id, conversation_seq, lag(conversation_seq) OVER (PARTITION BY conversation_id ORDER BY conversation_seq) AS prev \
         FROM chat.chat_messages WHERE conversation_id='bench-order-hot' OR conversation_id LIKE 'bench-order-spread-%'\
         ) s WHERE prev IS NOT NULL AND conversation_seq <> prev + 1",
    )
    .fetch_one(pool)
    .await
    .map_err(|error| format!("check benchmark sequence gaps: {error}"))?;
    if gap_count != 0 {
        return Err(format!("benchmark sequence gaps detected: {gap_count}"));
    }

    let outbox_mismatches = sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM chat.chat_conversations c \
         WHERE (c.id='bench-order-hot' OR c.id LIKE 'bench-order-spread-%') AND (\
         SELECT count(*) FROM chat.chat_messages m WHERE m.conversation_id=c.id\
         ) <> (\
         SELECT count(*) FROM chat.chat_event_outbox o WHERE o.conversation_id=c.id AND o.event_type='chat.message.delivery_state'\
         )",
    )
    .fetch_one(pool)
    .await
    .map_err(|error| format!("check benchmark outbox counts: {error}"))?;
    if outbox_mismatches != 0 {
        return Err(format!(
            "benchmark outbox count mismatches detected: {outbox_mismatches}"
        ));
    }

    Ok(json!({
        "status": "PASS",
        "hot_messages_including_warmup": expected_hot,
        "spread_messages_per_conversation": expected_spread,
        "checks": [
            "per-conversation sequences start at 1 and are contiguous",
            "conversation_seq values are unique per conversation",
            "client_message_id values are unique per conversation",
            "one delivery-state outbox row exists per benchmark message"
        ]
    }))
}

fn raw_samples(samples: &[Sample]) -> Value {
    Value::Array(
        samples
            .iter()
            .map(|sample| {
                json!({
                    "round": sample.round,
                    "worker": sample.worker,
                    "operation": sample.operation,
                    "wave": sample.wave,
                    "target": sample.target,
                    "status": sample.status,
                    "elapsed_ms": sample.elapsed_ms,
                })
            })
            .collect(),
    )
}

fn summarize(samples: &[Sample], wall: Duration) -> Value {
    let mut latencies = samples
        .iter()
        .map(|sample| sample.elapsed_ms)
        .collect::<Vec<_>>();
    latencies.sort_by(f64::total_cmp);
    let errors = samples.iter().filter(|sample| sample.status != 200).count();
    let percentile = |p: f64| {
        if latencies.is_empty() {
            return 0.0;
        }
        let index = ((p / 100.0) * latencies.len() as f64).ceil() as usize;
        latencies[index.saturating_sub(1).min(latencies.len() - 1)]
    };
    let sum = latencies.iter().sum::<f64>();
    json!({
        "samples": samples.len(),
        "errors": errors,
        "wall_ms": wall.as_secs_f64() * 1000.0,
        "throughput_per_second": if wall.is_zero() { 0.0 } else { (samples.len() - errors) as f64 / wall.as_secs_f64() },
        "latency_ms": {
            "mean": if latencies.is_empty() { 0.0 } else { sum / latencies.len() as f64 },
            "p50": percentile(50.0),
            "p95": percentile(95.0),
            "p99": percentile(99.0),
            "max": latencies.last().copied().unwrap_or(0.0),
        },
    })
}
