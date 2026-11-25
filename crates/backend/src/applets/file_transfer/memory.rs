//! Session-only receive storage. Response chunks retain the same reservation
//! until the last HTTP body releases them.

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use axum::body::Bytes;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use super::{
    FileChunkResponse, FileResumeEntry, FileTransferError, MAX_FILE_CHUNK_BYTES,
    ReceiveCacheContext, ValidatedChunkBatch,
};

const FILE_LIMIT: usize = 8 * 1024 * 1024;
const TOTAL_LIMIT: usize = 32 * 1024 * 1024;
const MAX_FILES: usize = 64;
const INACTIVITY: Duration = Duration::from_secs(15 * 60);
pub(crate) const SESSION_MEMORY_MODE: &str = "sessionMemory";

#[derive(Default)]
pub(crate) struct MemoryReceives {
    files: HashMap<String, ReceivedFile>,
    reserved: Arc<AtomicUsize>,
}

struct Reservation {
    budget: Arc<AtomicUsize>,
    size: usize,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.budget.fetch_sub(self.size, Ordering::AcqRel);
    }
}

struct Chunk {
    data: Zeroizing<Vec<u8>>,
    _reservation: Arc<Reservation>,
}

impl AsRef<[u8]> for Chunk {
    fn as_ref(&self) -> &[u8] {
        &self.data
    }
}

struct ReceivedFile {
    pairing: String,
    generation: String,
    offer_id: String,
    reservation: Arc<Reservation>,
    chunks: Vec<Option<Bytes>>,
    status: Option<FileResumeEntry>,
    last_activity: Instant,
}

impl ReceivedFile {
    fn scoped_to(&self, cache: &ReceiveCacheContext) -> bool {
        self.generation == cache.generation && self.pairing == cache.pairing_id
    }
}

impl MemoryReceives {
    pub(crate) fn clear(&mut self) {
        self.files.clear();
    }

    pub(crate) fn reap(&mut self, generation: &str) {
        self.files.retain(|_, file| {
            file.generation == generation
                && (file.last_activity.elapsed() < INACTIVITY
                    || file.status.as_ref().is_some_and(|status| status.complete))
        });
    }

    pub(crate) fn reserve(
        &mut self,
        cache: &ReceiveCacheContext,
        id: &str,
        offer_id: &str,
        size: u64,
    ) -> Result<bool, FileTransferError> {
        self.reap(&cache.generation);
        if let Some(file) = self.files.get_mut(id) {
            if file.scoped_to(cache)
                && file.offer_id == offer_id
                && file.reservation.size as u64 == size
            {
                file.last_activity = Instant::now();
                return Ok(false);
            }
            return Err(invalid(
                "remove the previous session file before approving this offer",
            ));
        }
        let size = usize::try_from(size)
            .ok()
            .filter(|size| (1..=FILE_LIMIT).contains(size))
            .ok_or_else(|| invalid("only files up to 8 MiB can be opened for this session"))?;
        if self.files.len() >= MAX_FILES
            || self
                .reserved
                .try_update(Ordering::AcqRel, Ordering::Acquire, |used| {
                    used.checked_add(size).filter(|total| *total <= TOTAL_LIMIT)
                })
                .is_err()
        {
            return Err(invalid(
                "session file memory is full; remove a session file or choose encrypted storage",
            ));
        }
        self.files.insert(
            id.to_owned(),
            ReceivedFile {
                pairing: cache.pairing_id.clone(),
                generation: cache.generation.clone(),
                offer_id: offer_id.to_owned(),
                reservation: Arc::new(Reservation {
                    budget: self.reserved.clone(),
                    size,
                }),
                chunks: vec![None; size.div_ceil(MAX_FILE_CHUNK_BYTES)],
                status: None,
                last_activity: Instant::now(),
            },
        );
        Ok(true)
    }

    pub(crate) fn contains(&self, cache: &ReceiveCacheContext, id: &str) -> bool {
        self.files.get(id).is_some_and(|file| file.scoped_to(cache))
    }

    pub(crate) fn remove(&mut self, cache: &ReceiveCacheContext, id: &str) {
        if self.contains(cache, id) {
            self.files.remove(id);
        }
    }

    pub(crate) fn entries(
        &self,
        cache: &ReceiveCacheContext,
    ) -> impl Iterator<Item = &FileResumeEntry> {
        self.files
            .values()
            .filter(|file| file.scoped_to(cache))
            .filter_map(|file| file.status.as_ref())
    }

    pub(crate) fn pause(&mut self, cache: &ReceiveCacheContext, id: &str, paused: bool) {
        if let Some(status) = self
            .files
            .get_mut(id)
            .filter(|file| file.scoped_to(cache))
            .and_then(|file| file.status.as_mut())
        {
            status.paused = paused;
        }
    }

    pub(crate) fn open(
        &self,
        cache: &ReceiveCacheContext,
        id: &str,
    ) -> Result<Option<(FileResumeEntry, Vec<Bytes>)>, FileTransferError> {
        let Some(file) = self.files.get(id).filter(|file| file.scoped_to(cache)) else {
            return Ok(None);
        };
        let status = file
            .status
            .as_ref()
            .filter(|status| status.complete)
            .ok_or_else(|| invalid("session file is not complete"))?;
        Ok(Some((
            status.clone(),
            file.chunks.iter().flatten().cloned().collect(),
        )))
    }

    pub(crate) fn receive(
        &mut self,
        cache: &ReceiveCacheContext,
        batch: &ValidatedChunkBatch,
    ) -> Result<FileChunkResponse, FileTransferError> {
        let first = &batch.chunks()[0];
        let id = &first.transfer_id;
        let file = self
            .files
            .get_mut(id)
            .filter(|file| file.scoped_to(cache))
            .ok_or_else(|| invalid("the session file reservation expired"))?;
        if file.chunks.len() != first.total_chunks {
            return Err(invalid("session file chunk count changed"));
        }
        if !file.status.as_ref().is_some_and(|status| status.complete) {
            let mut decoded = Vec::with_capacity(batch.chunks().len());
            for part in batch.chunks() {
                let bytes = URL_SAFE_NO_PAD
                    .decode(&part.data_base64)
                    .map_err(|_| invalid("invalid session file chunk"))?;
                let offset = part.index * MAX_FILE_CHUNK_BYTES;
                if bytes.len() != (file.reservation.size - offset).min(MAX_FILE_CHUNK_BYTES) {
                    return Err(invalid(
                        "session file chunk does not match the approved size",
                    ));
                }
                if let Some(previous) = &file.chunks[part.index] {
                    if previous.as_ref() != bytes {
                        return Err(invalid("session file chunk changed during retry"));
                    }
                } else {
                    decoded.push((part.index, bytes));
                }
            }
            for (index, data) in decoded {
                file.chunks[index] = Some(Bytes::from_owner(Chunk {
                    data: Zeroizing::new(data),
                    _reservation: file.reservation.clone(),
                }));
            }
            let received_chunks = file.chunks.iter().flatten().count();
            let complete = received_chunks == first.total_chunks;
            if complete {
                let mut digest = Sha256::new();
                for part in file.chunks.iter().flatten() {
                    digest.update(part);
                }
                if let Err(error) = super::integrity::verify_sha256_digest(
                    &digest.finalize(),
                    &first.content_sha256,
                ) {
                    file.status = None;
                    file.chunks.fill(None);
                    return Err(error);
                }
            }
            file.status = Some(FileResumeEntry {
                transfer_id: id.clone(),
                file_name: first.file_name.clone(),
                mime_type: first.mime_type.clone(),
                caption: first.caption.clone(),
                content_sha256: first.content_sha256.clone(),
                total_chunks: first.total_chunks,
                received_chunks,
                complete,
                paused: false,
                path: None,
                storage_mode: SESSION_MEMORY_MODE.to_owned(),
                saved_path: None,
                saved_storage_mode: None,
                direction: None,
            });
        }
        file.last_activity = Instant::now();
        let status = file
            .status
            .as_ref()
            .expect("a successful batch sets progress");
        Ok(FileChunkResponse {
            saved: true,
            complete: status.complete,
            path: None,
            transfer_id: id.clone(),
            received_chunks: status.received_chunks,
            total_chunks: status.total_chunks,
        })
    }
}

fn invalid(message: &str) -> FileTransferError {
    FileTransferError::BadRequest(message.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admits_only_bounded_files_and_keeps_reservations_until_readers_drop() {
        let cache = ReceiveCacheContext {
            key: Zeroizing::new([0; 32]),
            pairing_id: "pair".into(),
            generation: "test-generation".into(),
        };
        let mut store = MemoryReceives::default();
        assert!(
            store
                .reserve(&cache, "too-large", "offer", FILE_LIMIT as u64 + 1)
                .is_err()
        );
        for index in 0..TOTAL_LIMIT / FILE_LIMIT {
            store
                .reserve(&cache, &format!("file-{index}"), "offer", FILE_LIMIT as u64)
                .unwrap();
        }
        let response = Bytes::from_owner(Chunk {
            data: Zeroizing::new(vec![1]),
            _reservation: store.files["file-0"].reservation.clone(),
        });
        store.remove(&cache, "file-0");
        assert!(store.reserve(&cache, "another", "offer", 1).is_err());
        drop(response);
        assert!(
            store
                .reserve(&cache, "another", "offer", FILE_LIMIT as u64)
                .is_ok()
        );
    }
}
