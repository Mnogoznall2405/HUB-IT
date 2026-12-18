#![forbid(unsafe_code)]

use chatd_auth::{AccessTokenValidator, AuthError};
use chatd_store::ChatStore;
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use serde::Serialize;

const USER_ID: i32 = 910_001;
const SESSION_ID: &str = "sess-rust-auth-contract";
const SECRET: &str = "rust-auth-contract-secret";

#[derive(Serialize)]
struct Claims {
    sub: String,
    user_id: i64,
    role: String,
    session_id: String,
    jti: String,
    token_type: String,
    exp: usize,
}

fn token(jti: &str, token_type: &str, secret: &str) -> String {
    encode(
        &Header::new(Algorithm::HS256),
        &Claims {
            sub: "rust-auth-contract".into(),
            user_id: i64::from(USER_ID),
            role: "viewer".into(),
            session_id: SESSION_ID.into(),
            jti: jti.into(),
            token_type: token_type.into(),
            exp: 4_102_444_800,
        },
        &EncodingKey::from_secret(secret.as_bytes()),
    )
    .expect("test token signed")
}

async fn fixture() -> Option<(ChatStore, sqlx::PgPool)> {
    let url = std::env::var("CHAT_RUST_TEST_DATABASE_URL").ok()?;
    if !url.contains("hubit_chat_rust_test") {
        panic!("auth contract test refuses non-isolated database URL");
    }
    let store = ChatStore::connect(&url, 2)
        .await
        .expect("isolated test database must satisfy write schema contract");
    let pool = sqlx::PgPool::connect(&url)
        .await
        .expect("isolated test database must be reachable");
    Some((store, pool))
}

async fn cleanup(pool: &sqlx::PgPool) {
    sqlx::query("DELETE FROM system.auth_runtime_items WHERE namespace='revoked_jti' AND item_key LIKE 'rust-contract-%'")
        .execute(pool)
        .await
        .expect("cleanup revoked jtis");
    sqlx::query("DELETE FROM app.sessions WHERE session_id=$1")
        .bind(SESSION_ID)
        .execute(pool)
        .await
        .expect("cleanup session");
    sqlx::query("DELETE FROM app.users WHERE id=$1")
        .bind(USER_ID)
        .execute(pool)
        .await
        .expect("cleanup user");
}

async fn seed(pool: &sqlx::PgPool) {
    cleanup(pool).await;
    sqlx::query(
        "INSERT INTO app.users (id,username,email,full_name,is_active,role,use_custom_permissions,custom_permissions_json,auth_source,mailbox_password_enc,password_hash,password_salt,created_at,updated_at,totp_secret_enc,is_2fa_enabled) \
         VALUES ($1,'rust-auth-contract','rust-auth-contract@example.test','Rust Auth',true,'viewer',false,'[]','local','','','',now(),now(),'',false)",
    )
    .bind(USER_ID)
    .execute(pool)
    .await
    .expect("seed user");
    sqlx::query(
        "INSERT INTO app.sessions (session_id,user_id,username,role,ip_address,user_agent,created_at,last_seen_at,expires_at,idle_expires_at,is_active,status,login_network_zone) \
         VALUES ($1,$2,'rust-auth-contract','viewer','127.0.0.1','rust-test',now(),now(),now()+interval '30 minutes',now()+interval '30 minutes',true,'active','external')",
    )
    .bind(SESSION_ID)
    .bind(USER_ID)
    .execute(pool)
    .await
    .expect("seed session");
}

#[tokio::test]
async fn access_token_matches_persisted_auth_contract() {
    let Some((store, pool)) = fixture().await else {
        return;
    };
    seed(&pool).await;
    let validator = AccessTokenValidator::new(vec![SECRET.into()]).expect("validator");

    let valid = token("rust-contract-valid", "access", SECRET);
    let principal = validator
        .authenticate(&valid, &store)
        .await
        .expect("valid access token accepted");
    assert_eq!(principal.user_id.0, i64::from(USER_ID));
    assert_eq!(principal.username, "rust-auth-contract");

    let wrong_key = token("rust-contract-wrong-key", "access", "wrong-secret");
    assert!(matches!(
        validator.authenticate(&wrong_key, &store).await,
        Err(AuthError::InvalidCredentials)
    ));

    let refresh = token("rust-contract-refresh", "refresh", SECRET);
    assert!(matches!(
        validator.authenticate(&refresh, &store).await,
        Err(AuthError::InvalidCredentials)
    ));

    sqlx::query(
        "UPDATE app.sessions SET last_seen_at=now()-interval '31 minutes' WHERE session_id=$1",
    )
    .bind(SESSION_ID)
    .execute(&pool)
    .await
    .expect("expire external session idle window");
    assert!(matches!(
        validator.authenticate(&valid, &store).await,
        Err(AuthError::InvalidCredentials)
    ));
    sqlx::query("UPDATE app.sessions SET last_seen_at=now() WHERE session_id=$1")
        .bind(SESSION_ID)
        .execute(&pool)
        .await
        .expect("restore session activity");

    sqlx::query("UPDATE app.sessions SET expires_at=now()-interval '1 minute' WHERE session_id=$1")
        .bind(SESSION_ID)
        .execute(&pool)
        .await
        .expect("expire absolute session window");
    assert!(matches!(
        validator.authenticate(&valid, &store).await,
        Err(AuthError::InvalidCredentials)
    ));
    sqlx::query(
        "UPDATE app.sessions SET expires_at=now()+interval '30 minutes' WHERE session_id=$1",
    )
    .bind(SESSION_ID)
    .execute(&pool)
    .await
    .expect("restore absolute session window");

    sqlx::query(
        "UPDATE app.sessions SET ip_address='10.42.0.8',login_network_zone='external',last_seen_at=now()-interval '31 minutes' WHERE session_id=$1",
    )
    .bind(SESSION_ID)
    .execute(&pool)
    .await
    .expect("mislabel internal session as external");
    validator
        .authenticate(&valid, &store)
        .await
        .expect("internal login ip keeps long idle window despite wrong zone");
    sqlx::query(
        "UPDATE app.sessions SET ip_address='8.8.8.8',last_seen_at=now()-interval '31 minutes' WHERE session_id=$1",
    )
    .bind(SESSION_ID)
    .execute(&pool)
    .await
    .expect("make session external");
    assert!(matches!(
        validator.authenticate(&valid, &store).await,
        Err(AuthError::InvalidCredentials)
    ));
    sqlx::query(
        "UPDATE app.sessions SET ip_address='127.0.0.1',last_seen_at=now() WHERE session_id=$1",
    )
    .bind(SESSION_ID)
    .execute(&pool)
    .await
    .expect("restore external session fixture");

    sqlx::query("INSERT INTO system.auth_runtime_items (namespace,item_key,value_text,expires_at,created_at,updated_at) VALUES ('revoked_jti','rust-contract-revoked','1',now()+interval '10 minutes',now(),now()) ON CONFLICT (namespace,item_key) DO UPDATE SET expires_at=excluded.expires_at")
        .execute(&pool)
        .await
        .expect("revoke jti");
    let revoked = token("rust-contract-revoked", "access", SECRET);
    assert!(matches!(
        validator.authenticate(&revoked, &store).await,
        Err(AuthError::InvalidCredentials)
    ));

    sqlx::query("UPDATE app.sessions SET status='terminated' WHERE session_id=$1")
        .bind(SESSION_ID)
        .execute(&pool)
        .await
        .expect("terminate session");
    assert!(matches!(
        validator.authenticate(&valid, &store).await,
        Err(AuthError::InvalidCredentials)
    ));

    sqlx::query("UPDATE app.sessions SET status='active' WHERE session_id=$1")
        .bind(SESSION_ID)
        .execute(&pool)
        .await
        .expect("restore session");
    sqlx::query("UPDATE app.users SET is_active=false WHERE id=$1")
        .bind(USER_ID)
        .execute(&pool)
        .await
        .expect("deactivate user");
    assert!(matches!(
        validator.authenticate(&valid, &store).await,
        Err(AuthError::UserInactive)
    ));

    cleanup(&pool).await;
}
