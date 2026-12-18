use chatd_store::ChatStore;

#[tokio::main]
async fn main() {
    let database_url = std::env::var("CHAT_RUST_TEST_DATABASE_URL")
        .expect("CHAT_RUST_TEST_DATABASE_URL is required");
    if !database_url.contains("hubit_chat_rust_test") {
        panic!("example refuses non-isolated database URL");
    }
    let message_id = std::env::args()
        .nth(1)
        .expect("usage: process_delivery_job <message_id>");
    let store = ChatStore::connect(&database_url, 2)
        .await
        .expect("connect isolated store");
    if let Some(start_ms) = std::env::args()
        .nth(2)
        .and_then(|value| value.parse::<u128>().ok())
    {
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock")
            .as_millis();
        if start_ms > now_ms {
            tokio::time::sleep(std::time::Duration::from_millis((start_ms - now_ms) as u64)).await;
        }
    }
    let claim_started_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock")
        .as_millis();
    println!("CLAIM_START_MS={claim_started_ms}");
    let application = store
        .process_delivery_state_for_message(&message_id)
        .await
        .expect("process delivery state");
    match application {
        Some(application) => println!(
            "PROCESSED conversation_id={} message_id={} members={}",
            application.conversation_id,
            application.message_id,
            application.member_user_ids.len()
        ),
        None => println!("NO_CLAIMABLE_JOB"),
    }
}
