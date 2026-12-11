//! QR pairing codes: rendered and read by the local backend so the web client
//! never needs third-party codec libraries.

use quircs::Quirc;
use std::fmt::Write;

const MAX_QR_DATA_BYTES: usize = 2048;
const MAX_SCAN_PIXELS: usize = 480 * 480;
const MIN_SCAN_SIDE: usize = 21;
const QUIET_ZONE: usize = 4;

/// Render one pairing payload as QR module geometry. The payload is encoded
/// into the path shape only; no data ever enters the returned markup strings.
pub(crate) fn render_code(data: &str) -> Result<(u32, String), String> {
    let trimmed = data.trim();
    if trimmed.is_empty() {
        return Err("qr data is required".to_string());
    }
    if trimmed.len() > MAX_QR_DATA_BYTES {
        return Err("qr data is too large".to_string());
    }
    let code = qrcode::QrCode::new(trimmed.as_bytes())
        .map_err(|_| "qr data could not be encoded".to_string())?;
    let width = code.width();
    let colors = code.to_colors();
    let quiet = QUIET_ZONE as u32;
    let span = width as u32 + quiet * 2;
    let mut path = String::with_capacity(width * width);
    for y in 0..width {
        for x in 0..width {
            if colors[y * width + x] == qrcode::Color::Dark {
                let x = x as u32 + quiet;
                let y = y as u32 + quiet;
                let _ = write!(path, "M{x} {y}h1v1h-1z");
            }
        }
    }
    Ok((span, path))
}

/// Decode the first QR code in one grayscale camera or image frame.
///
/// Still images in particular arrive washed out or with the code modules
/// landing near one pixel, so a frame is retried through a contrast
/// normalised pass and an enlarged pass before reporting no code.
pub(crate) fn decode_gray(
    pixels: &[u8],
    width: usize,
    height: usize,
) -> Result<Option<String>, String> {
    if width < MIN_SCAN_SIDE
        || height < MIN_SCAN_SIDE
        || width.saturating_mul(height) > MAX_SCAN_PIXELS
    {
        return Err("qr scan frame size is invalid".to_string());
    }
    if pixels.len() != width * height {
        return Err("qr scan frame is truncated".to_string());
    }
    if let Some(text) = decode_pass(pixels, width, height) {
        return Ok(Some(text));
    }
    // Screenshots and photos often compress the code toward the background
    // gray; a global Otsu threshold restores the two-tone module shape.
    let binarized = binarize_otsu(pixels);
    if let Some(text) = decode_pass(&binarized, width, height) {
        return Ok(Some(text));
    }
    // Modules sampled near one pixel alias against the frame grid; enlarging
    // gives the detector a doubled module size to lock onto.
    let enlarged = upscale_2x(pixels, width, height);
    if let Some(text) = decode_pass(&enlarged, width * 2, height * 2) {
        return Ok(Some(text));
    }
    Ok(None)
}

/// Decode the first QR code in one already-validated grayscale frame.
fn decode_pass(pixels: &[u8], width: usize, height: usize) -> Option<String> {
    let mut scanner = Quirc::default();
    for code in scanner.identify(width, height, pixels) {
        let Ok(code) = code else { continue };
        let Ok(decoded) = code.decode() else {
            continue;
        };
        if decoded.payload.is_empty() || decoded.payload.len() > MAX_QR_DATA_BYTES {
            continue;
        }
        if let Ok(text) = String::from_utf8(decoded.payload) {
            return Some(text);
        }
    }
    None
}

/// Split a grayscale frame at its Otsu threshold into pure black and white.
fn binarize_otsu(pixels: &[u8]) -> Vec<u8> {
    let mut histogram = [0_usize; 256];
    for value in pixels {
        histogram[*value as usize] += 1;
    }
    let total = pixels.len() as f64;
    let mut sum_all = 0.0;
    for (value, count) in histogram.iter().enumerate() {
        sum_all += value as f64 * *count as f64;
    }
    let mut background_count = 0.0;
    let mut background_sum = 0.0;
    let mut best_threshold = 0_u8;
    let mut best_variance = -1.0;
    for (value, count) in histogram.iter().enumerate() {
        background_count += *count as f64;
        if background_count == 0.0 {
            continue;
        }
        let foreground_count = total - background_count;
        if foreground_count == 0.0 {
            break;
        }
        background_sum += value as f64 * *count as f64;
        let background_mean = background_sum / background_count;
        let foreground_mean = (sum_all - background_sum) / foreground_count;
        let difference = background_mean - foreground_mean;
        let variance = background_count * foreground_count * difference * difference;
        if variance > best_variance {
            best_variance = variance;
            best_threshold = value as u8;
        }
    }
    pixels
        .iter()
        .map(|value| if *value <= best_threshold { 0 } else { 255 })
        .collect()
}

/// Nearest-neighbour 2x enlargement of a grayscale frame.
fn upscale_2x(pixels: &[u8], width: usize, height: usize) -> Vec<u8> {
    let mut enlarged = vec![0_u8; width * height * 4];
    for y in 0..height {
        for x in 0..width {
            let value = pixels[y * width + x];
            let target = (y * 2) * (width * 2) + x * 2;
            enlarged[target] = value;
            enlarged[target + 1] = value;
            enlarged[target + width * 2] = value;
            enlarged[target + width * 2 + 1] = value;
        }
    }
    enlarged
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rasterize(data: &str, scale: usize) -> (Vec<u8>, usize, usize) {
        let code = qrcode::QrCode::new(data.as_bytes()).unwrap();
        let width = code.width();
        let colors = code.to_colors();
        let span = (width + 2 * QUIET_ZONE) * scale;
        let mut pixels = vec![255_u8; span * span];
        for y in 0..width {
            for x in 0..width {
                if colors[y * width + x] != qrcode::Color::Dark {
                    continue;
                }
                for dy in 0..scale {
                    for dx in 0..scale {
                        let px = (x + QUIET_ZONE) * scale + dx;
                        let py = (y + QUIET_ZONE) * scale + dy;
                        pixels[py * span + px] = 0;
                    }
                }
            }
        }
        (pixels, span, span)
    }

    #[test]
    fn pairing_links_round_trip_through_render_and_decode() {
        let link = "securecomms://connect?profile=round-trip";
        let (span, path) = render_code(link).expect("link should render");
        let code = qrcode::QrCode::new(link.as_bytes()).unwrap();
        assert_eq!(span as usize, code.width() + 8);
        assert!(path.starts_with("M4 4"));
        assert!(!path.contains(link), "payload must not leak into geometry");
        let (pixels, width, height) = rasterize(link, 4);
        let decoded = decode_gray(&pixels, width, height)
            .expect("frame should scan")
            .expect("frame should contain a code");
        assert_eq!(decoded, link);
    }

    #[test]
    fn invalid_render_and_scan_inputs_fail_closed() {
        assert!(render_code("").is_err());
        assert!(render_code(&"x".repeat(MAX_QR_DATA_BYTES + 1)).is_err());
        assert!(decode_gray(&[0; 16], 4, 4).is_err());
        assert!(decode_gray(&[0; 25], 10, 10).is_err());
        assert!(decode_gray(&[0; 10], 5, 5).is_err());
        // A quiet white frame carries no code.
        let (pixels, width, height) = rasterize("x", 1);
        let mut blank = pixels;
        blank.fill(255);
        assert_eq!(decode_gray(&blank, width, height).unwrap(), None);
    }

    #[test]
    fn tiny_codes_decode_without_manual_rescaling() {
        let link = "securecomms://connect?profile=tiny";
        for scale in [1_usize, 2] {
            let (pixels, width, height) = rasterize(link, scale);
            let decoded = decode_gray(&pixels, width, height)
                .expect("small code should scan")
                .expect("small code should contain a payload");
            assert_eq!(decoded, link);
        }
    }

    #[test]
    fn enlargement_doubles_frame_geometry() {
        let pixels = vec![10_u8, 20, 30, 40];
        let enlarged = upscale_2x(&pixels, 2, 2);
        assert_eq!(enlarged.len(), 16);
        assert_eq!(
            enlarged,
            vec![
                10, 10, 20, 20, 10, 10, 20, 20, 30, 30, 40, 40, 30, 30, 40, 40
            ]
        );
    }

    #[test]
    fn otsu_threshold_restores_low_contrast_codes() {
        let link = "securecomms://connect?profile=faded";
        let (mut pixels, width, height) = rasterize(link, 4);
        // Compress both tones toward mid gray like a washed-out screenshot.
        for value in &mut pixels {
            *value = if *value == 0 { 120 } else { 180 };
        }
        let restored = binarize_otsu(&pixels);
        assert!(restored.contains(&0));
        assert!(restored.contains(&255));
        let decoded = decode_gray(&restored, width, height)
            .expect("restored frame should scan")
            .expect("restored frame should contain a payload");
        assert_eq!(decoded, link);
    }
}
