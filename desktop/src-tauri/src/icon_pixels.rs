use image::{DynamicImage, Rgba, RgbaImage, imageops::{self, FilterType}};

const DARK: Rgba<u8> = Rgba([31, 32, 48, 255]); // --v2-surface-raised
const LIGHT: Rgba<u8> = Rgba([224, 228, 234, 255]);

fn crop_clear(image: &RgbaImage) -> RgbaImage {
    let (mut left, mut top, mut right, mut bottom) = (image.width(), image.height(), 0, 0);
    for (x, y, p) in image.enumerate_pixels() {
        if p[3] > 16 { left = left.min(x); top = top.min(y); right = right.max(x); bottom = bottom.max(y); }
    }
    if left > right || top > bottom { return image.clone(); }
    imageops::crop_imm(image, left, top, right - left + 1, bottom - top + 1).to_image()
}

fn rounded_tile(image: &RgbaImage) -> bool {
    let (w, h) = image.dimensions();
    if w.min(h) * 10 < w.max(h) * 9 { return false; }
    let opaque = image.pixels().filter(|p| p[3] >= 245).count();
    if opaque * 100 < (w * h) as usize * 85 { return false; }
    // A rounded square has an opaque middle in both axes; a circle or loose mark does not.
    image.enumerate_pixels().all(|(x, y, p)| {
        let middle = (x >= w / 4 && x < w * 3 / 4) || (y >= h / 4 && y < h * 3 / 4);
        let fringe = x < w / 64 + 1 || y < h / 64 + 1 || x >= w - w / 64 - 1 || y >= h - h / 64 - 1;
        !middle || fringe || p[3] >= 245
    })
}

fn luminance(p: &Rgba<u8>) -> f64 {
    let channel = |v: u8| { let c = v as f64 / 255.0; if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) } };
    0.2126 * channel(p[0]) + 0.7152 * channel(p[1]) + 0.0722 * channel(p[2])
}

pub(super) fn tile(image: DynamicImage) -> RgbaImage {
    let cropped = crop_clear(&image.to_rgba8());
    let rounded = rounded_tile(&cropped);
    let mut weight = 0u64; let mut readable = 0u64;
    let dark_luminance = luminance(&DARK) + 0.05;
    for p in cropped.pixels().filter(|p| !rounded && p[3] > 16) {
        weight += p[3] as u64;
        if (luminance(p) + 0.05) / dark_luminance >= 3.0 { readable += p[3] as u64; }
    }
    let background = if rounded { Rgba([0, 0, 0, 0]) }
        else if readable * 5 >= weight * 4 { DARK } else { LIGHT };
    // Loose marks have breathing room; an already rounded app tile fills the square itself.
    let side = if rounded { 128 } else { 108 };
    let scale = side as f64 / cropped.width().max(cropped.height()) as f64;
    let resized = imageops::resize(&cropped, (cropped.width() as f64 * scale).round().max(1.0) as u32,
        (cropped.height() as f64 * scale).round().max(1.0) as u32, FilterType::Lanczos3);
    let mut result = RgbaImage::from_pixel(128, 128, background);
    imageops::overlay(&mut result, &resized, ((128 - resized.width()) / 2) as i64, ((128 - resized.height()) / 2) as i64);
    if !rounded { for p in result.pixels_mut() { p[3] = 255; } }
    result
}

fn remove_plate(image: &mut RgbaImage) {
    // Transparent corners already identify an unplated icon. Otherwise use the dominant
    // perimeter colour, quantized to tolerate JPEG/export noise, and remove only that tone.
    if image.pixels().any(|p| p[3] < 240) { return; }
    let (w, h) = image.dimensions();
    let mut counts = std::collections::BTreeMap::<[u8; 3], usize>::new();
    for (x, y, p) in image.enumerate_pixels() {
        if x == 0 || y == 0 || x == w - 1 || y == h - 1 {
            *counts.entry([p[0] / 8, p[1] / 8, p[2] / 8]).or_default() += 1;
        }
    }
    let Some((tone, count)) = counts.into_iter().max_by_key(|(_, count)| *count) else { return; };
    if count * 2 < (2 * w + 2 * h - 4) as usize { return; }
    let matches = |p: &Rgba<u8>| (0..3).all(|c| p[c].abs_diff(tone[c] * 8 + 4) <= 22);
    if image.pixels().all(matches) { return; } // A solid coloured tile is itself the picture.
    for p in image.pixels_mut() { if matches(p) { *p = Rgba([0, 0, 0, 0]); } }
}

/// A 16x16 premultiplied RGBA thumbnail of the foreground of the delivered 128px PNG.
/// Its version is implicit in the 1024-byte length; a future algorithm needs another field.
pub(crate) fn fingerprint(png: &[u8]) -> Vec<u8> {
    let Ok(image) = image::load_from_memory(png) else { return vec![]; };
    if image.width() != 128 || image.height() != 128 { return vec![]; }
    let mut rgba = image.to_rgba8();
    remove_plate(&mut rgba);
    let cropped = crop_clear(&rgba);
    let thumb = DynamicImage::ImageRgba8(cropped).resize(16, 16, FilterType::Triangle).to_rgba8();
    let mut sample = RgbaImage::new(16, 16);
    imageops::overlay(&mut sample, &thumb, ((16 - thumb.width()) / 2) as i64, ((16 - thumb.height()) / 2) as i64);
    for p in sample.pixels_mut() { for c in 0..3 { p[c] = ((p[c] as u16 * p[3] as u16) / 255) as u8; } }
    sample.into_raw()
}
