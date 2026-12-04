use anyhow::{Context, Result};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

pub(super) fn build_public_asset_cache(
    public_dir: &Path,
    expected_hashes: Option<&HashMap<String, [u8; 32]>>,
) -> Result<HashMap<PathBuf, Vec<u8>>> {
    fn visit(
        directory: &Path,
        canonical_root: &Path,
        assets: &mut HashMap<PathBuf, Vec<u8>>,
    ) -> Result<()> {
        for entry in std::fs::read_dir(directory).with_context(|| {
            format!("failed to inspect public assets in {}", directory.display())
        })? {
            let entry = entry.context("failed to inspect a public asset entry")?;
            let path = entry.path();
            let metadata = std::fs::symlink_metadata(&path)
                .with_context(|| format!("failed to inspect public asset {}", path.display()))?;
            if metadata.file_type().is_symlink() {
                anyhow::bail!(
                    "public asset must not be a symbolic link: {}",
                    path.display()
                );
            }
            if metadata.is_dir() {
                visit(&path, canonical_root, assets)?;
                continue;
            }
            if !metadata.is_file() {
                anyhow::bail!("public asset is not a regular file: {}", path.display());
            }
            let canonical = std::fs::canonicalize(&path)
                .with_context(|| format!("failed to resolve public asset {}", path.display()))?;
            if !canonical.starts_with(canonical_root) {
                anyhow::bail!("public asset resolves outside its root: {}", path.display());
            }
            let bytes = std::fs::read(&canonical)
                .with_context(|| format!("failed to read public asset {}", path.display()))?;
            assets.insert(canonical, bytes);
        }
        Ok(())
    }

    let canonical_root = std::fs::canonicalize(public_dir).with_context(|| {
        format!(
            "failed to resolve public asset directory {}",
            public_dir.display()
        )
    })?;
    let mut assets = HashMap::new();
    if let Some(expected_hashes) = expected_hashes {
        for (relative, expected) in expected_hashes {
            let relative_path = Path::new(relative);
            if relative_path.as_os_str().is_empty()
                || !relative_path
                    .components()
                    .all(|component| matches!(component, std::path::Component::Normal(_)))
            {
                anyhow::bail!("embedded public asset path is unsafe: {relative}");
            }
            let path = canonical_root.join(relative_path);
            let metadata = std::fs::symlink_metadata(&path)
                .with_context(|| format!("failed to inspect public asset {}", path.display()))?;
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                anyhow::bail!(
                    "embedded public asset is not a regular file: {}",
                    path.display()
                );
            }
            let canonical = std::fs::canonicalize(&path)
                .with_context(|| format!("failed to resolve public asset {}", path.display()))?;
            if !canonical.starts_with(&canonical_root) {
                anyhow::bail!(
                    "embedded public asset resolves outside its root: {}",
                    path.display()
                );
            }
            let bytes = std::fs::read(&canonical)?;
            let actual: [u8; 32] = Sha256::digest(&bytes).into();
            if !bool::from(subtle::ConstantTimeEq::ct_eq(
                expected.as_slice(),
                actual.as_slice(),
            )) {
                anyhow::bail!(
                    "embedded public asset failed its integrity check: {}",
                    path.display()
                );
            }
            assets.insert(canonical, bytes);
        }
    } else {
        visit(&canonical_root, &canonical_root, &mut assets)?;
    }
    Ok(assets)
}
