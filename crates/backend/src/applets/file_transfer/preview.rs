//! Check image metadata before handing authenticated file bytes to a renderer.

use std::io::{self, BufRead, Read, Seek, SeekFrom};

use axum::body::Bytes;
use imagesize::ImageType;

use super::FileTransferError;

const MAX_IMAGE_EDGE: usize = 4_096;
const MAX_IMAGE_PIXELS: usize = 4_194_304;

pub(crate) fn mime_essence(mime: &str) -> String {
    mime.split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

pub(crate) fn validate_inline_image_chunks(
    mime: &str,
    chunks: &[Bytes],
) -> Result<(), FileTransferError> {
    validate_inline_image(
        mime,
        ChunkReader {
            chunks,
            position: 0,
        },
    )
}

pub(super) fn validate_inline_image(
    mime: &str,
    mut reader: impl BufRead + Seek,
) -> Result<(), FileTransferError> {
    let mime = mime_essence(mime);
    let expected = match mime.as_str() {
        "image/png" => ImageType::Png,
        "image/jpeg" => ImageType::Jpeg,
        "image/gif" => ImageType::Gif,
        "image/webp" => ImageType::Webp,
        "image/avif" => {
            // This parser compares image areas in usize before returning dimensions.
            // The product of two container fields fits only on 64-bit targets.
            #[cfg(not(target_pointer_width = "64"))]
            return Err(FileTransferError::BadRequest(
                "AVIF inline preview requires a 64-bit build".to_string(),
            ));
            #[cfg(target_pointer_width = "64")]
            ImageType::Heif(imagesize::Compression::Av1)
        }
        _ => return Ok(()),
    };
    let detected = imagesize::reader_type(&mut reader).map_err(|_| invalid_image())?;
    if detected != expected {
        return Err(invalid_image());
    }
    let size = detected
        .reader_size(&mut reader)
        .map_err(|_| invalid_image())?;
    validate_dimensions(size.width, size.height)
}

// Image metadata parsers seek across chunks without copying the accepted file.
struct ChunkReader<'a> {
    chunks: &'a [Bytes],
    position: usize,
}

impl BufRead for ChunkReader<'_> {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        let mut offset = self.position;
        for chunk in self.chunks {
            if offset < chunk.len() {
                return Ok(&chunk[offset..]);
            }
            offset -= chunk.len();
        }
        Ok(&[])
    }

    fn consume(&mut self, amount: usize) {
        self.position += amount;
    }
}

impl Read for ChunkReader<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let amount = self.fill_buf()?.read(buffer)?;
        self.consume(amount);
        Ok(amount)
    }
}

impl Seek for ChunkReader<'_> {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        let position = match from {
            SeekFrom::Start(offset) => i128::from(offset),
            SeekFrom::Current(offset) => self.position as i128 + i128::from(offset),
            SeekFrom::End(offset) => {
                let length: usize = self.chunks.iter().map(Bytes::len).sum();
                length as i128 + i128::from(offset)
            }
        };
        self.position = usize::try_from(position).map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidInput, "invalid image read position")
        })?;
        Ok(self.position as u64)
    }
}

fn invalid_image() -> FileTransferError {
    FileTransferError::BadRequest("file has invalid image metadata for inline preview".to_string())
}

fn validate_dimensions(width: usize, height: usize) -> Result<(), FileTransferError> {
    if width == 0
        || height == 0
        || width > MAX_IMAGE_EDGE
        || height > MAX_IMAGE_EDGE
        || width * height > MAX_IMAGE_PIXELS
    {
        return Err(FileTransferError::BadRequest(
            "image dimensions exceed the inline preview limit".to_string(),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;

    fn validate(mime: &str, data: &[u8]) -> Result<(), FileTransferError> {
        validate_inline_image(mime, Cursor::new(data))
    }

    fn png_header(width: u32, height: u32) -> Vec<u8> {
        let mut header = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
        header.extend_from_slice(&width.to_be_bytes());
        header.extend_from_slice(&height.to_be_bytes());
        header
    }

    #[test]
    fn inline_images_require_the_declared_format_and_bounded_dimensions() {
        let small = png_header(2_048, 2_048);
        assert!(validate(" Image/PNG ; metadata=ignored", &small).is_ok());
        assert!(validate("image/jpeg", &small).is_err());
        assert!(validate("image/png", &small[..16]).is_err());
        assert!(validate("image/png", &png_header(4_097, 1)).is_err());
        assert!(validate("image/png", &png_header(2_049, 2_048)).is_err());
        assert!(validate("image/png", &png_header(0, 100)).is_err());
        assert!(validate("audio/webm;codecs=opus", b"audio").is_ok());
    }

    #[test]
    fn gif_logical_screen_must_fit_the_preview_limit() {
        let mut header = *b"GIF89a\0\x08\0\x08\0\0\0";
        assert!(validate("image/gif", &header).is_ok());
        header[6..8].copy_from_slice(&2_049_u16.to_le_bytes());
        assert!(validate("image/gif", &header).is_err());
    }

    #[test]
    fn image_metadata_can_cross_session_chunks() {
        let chunks = |width| {
            png_header(width, 2_048)
                .chunks(5)
                .map(Bytes::copy_from_slice)
                .collect::<Vec<_>>()
        };
        assert!(validate_inline_image_chunks("image/png", &chunks(2_048)).is_ok());
        assert!(validate_inline_image_chunks("image/png", &chunks(2_049)).is_err());
        assert!(validate_inline_image_chunks("image/png", &[]).is_err());
    }

    #[cfg(not(target_pointer_width = "64"))]
    #[test]
    fn avif_is_rejected_before_parsing_on_32_bit_builds() {
        let error = validate("image/avif", &[]).unwrap_err();
        assert!(matches!(
            error,
            FileTransferError::BadRequest(message) if message == "AVIF inline preview requires a 64-bit build"
        ));
    }
}
