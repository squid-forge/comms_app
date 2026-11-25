use anyhow::Result;

#[tokio::main]
async fn main() -> Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("Secure Comms {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    secure_comms_backend::run_from_env().await
}
