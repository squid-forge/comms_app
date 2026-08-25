use anyhow::Result;

#[tokio::main]
async fn main() -> Result<()> {
    secure_comms_backend::run_from_env().await
}
