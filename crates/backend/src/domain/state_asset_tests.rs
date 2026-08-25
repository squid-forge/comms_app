use super::build_public_asset_cache;
use std::{fs, time::SystemTime};

#[test]
fn public_assets_are_snapshotted_at_startup() {
    let nonce = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .expect("system clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "secure-comms-public-assets-{}-{nonce}",
        std::process::id()
    ));
    fs::create_dir_all(&root).expect("create public directory");
    let asset = root.join("app.js");
    fs::write(&asset, b"verified startup bytes").expect("write public asset");

    let cache = build_public_asset_cache(&root, None).expect("build public asset cache");
    let canonical = fs::canonicalize(&asset).expect("canonical asset path");
    fs::write(&asset, b"changed after startup").expect("replace public asset");

    assert_eq!(
        cache.get(&canonical).map(Vec::as_slice),
        Some(b"verified startup bytes".as_slice())
    );
    fs::remove_dir_all(root).expect("remove public directory");
}
