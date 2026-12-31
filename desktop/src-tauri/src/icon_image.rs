use image::{DynamicImage, ImageFormat};
#[path = "icon_pixels.rs"]
mod pixels;
pub(crate) use pixels::fingerprint;
use std::io::{Cursor, Read};
use std::path::Path;
use sha2::{Digest, Sha256};

pub(crate) const MAX_INPUT: u64 = 16 * 1024 * 1024;
const MAX_SIDE: u32 = 4096;
// Official create-tauri-app templates at e165c55fe0562fad928822c4b8c7f3559163cde4,
// templates/_base_/src-tauri/icons; exact source digests, never filename guesses.
const STOCK: &[&str] = &[
    "2b8ad2d33455a8f736fc3a8ebf8f0bdea8848ad4c0db48a2833bd0f9cd775932",
    "1f3689f6374b0553996fdc99743799216703835070145d7f0e6ec11e6280139e",
    "69194785eef4323955af73b0c03362ac0804db056c2424f9715076cabc0ed103",
    "d151f11e325f7502de0c739a2e51697aa569fd4701ae6e11fae1a3b4c7d5f157",
    "b5d93c8ec365c08b11bd006e46a46e227c681d30bb295af3d017573bfc752a83",
    "3dc10493b7de48a61de58f768f8a5708d3a44a068c148cedf0502b9b9b71ba5d",
    "e38ca88e1d5490f3dcbc3c3fa525f7fcb7b80fff3cb2f3a4eb1b2d018c0915c1",
];

pub(crate) fn hash(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn read_bounded(path: &Path) -> Option<Vec<u8>> {
    let file = std::fs::File::open(path).ok()?;
    if !file.metadata().ok()?.is_file() { return None; }
    let mut bytes = Vec::new();
    file.take(MAX_INPUT + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= MAX_INPUT).then_some(bytes)
}

fn raster(bytes: &[u8]) -> Option<DynamicImage> {
    let mut reader = image::ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(80 * 1024 * 1024);
    reader.limits(limits);
    reader.decode().ok()
}

fn svg(bytes: &[u8]) -> Option<DynamicImage> {
    // Disable file/network/data references: a logo cannot read another file from this Mac.
    let mut options = resvg::usvg::Options::default();
    options.image_href_resolver = resvg::usvg::ImageHrefResolver {
        resolve_data: Box::new(|_, _, _| None),
        resolve_string: Box::new(|_, _| None),
    };
    let tree = resvg::usvg::Tree::from_data(bytes, &options).ok()?;
    let size = tree.size();
    if size.width() > MAX_SIDE as f32 || size.height() > MAX_SIDE as f32 { return None; }
    let scale = 128.0 / size.width().max(size.height());
    let mut pixmap = resvg::tiny_skia::Pixmap::new((size.width() * scale).ceil() as u32, (size.height() * scale).ceil() as u32)?;
    resvg::render(&tree, resvg::tiny_skia::Transform::from_scale(scale, scale), &mut pixmap.as_mut());
    raster(&pixmap.encode_png().ok()?)
}

fn icns(bytes: &[u8]) -> Option<DynamicImage> {
    if bytes.len() < 8 || &bytes[..4] != b"icns" { return None; }
    let length = u32::from_be_bytes(bytes[4..8].try_into().ok()?) as usize;
    if length != bytes.len() { return None; }
    let mut offset = 8;
    while offset < length {
        let size = u32::from_be_bytes(bytes.get(offset + 4..offset + 8)?.try_into().ok()?) as usize;
        if size < 8 || size > length - offset { return None; }
        offset += size;
    }
    let family = icns::IconFamily::read(Cursor::new(bytes)).ok()?;
    let mut types = family.available_icons();
    types.sort_by_key(|t| std::cmp::Reverse(t.pixel_width()));
    for kind in types {
        if kind.pixel_width() > MAX_SIDE || kind.pixel_height() > MAX_SIDE { continue; }
        let element = family.elements.iter().find(|e| e.icon_type() == Some(kind))?;
        if element.data.starts_with(b"\x89PNG\r\n\x1a\n") {
            if let Some(image) = raster(&element.data) { return Some(image); }
            continue;
        }
        if element.data.starts_with(&[0, 0, 0, 12, b'j', b'P', b' ', b' ']) {
            let settings = hayro_jpeg2000::DecodeSettings::default();
            let header = hayro_jpeg2000::Image::new(&element.data, &settings).ok()?;
            if header.width() > MAX_SIDE || header.height() > MAX_SIDE { continue; }
        }
        if let Ok(icon) = family.get_icon_with_type(kind) {
            let mut png = Vec::new();
            if icon.write_png(&mut png).is_ok() {
                if let Some(decoded) = raster(&png) { return Some(decoded); }
            }
        }
    }
    None
}

// The shipped application icon has a white square baked into its pixels, outside the dark
// rounded mark. Only those exact source assets are trimmed; unrelated white logos keep theirs.
fn trim_app_frame(image: DynamicImage, digest: &str) -> DynamicImage {
    const OWN: &[&str] = &[
        "984ab8f49b2abe188b651512c9b3520e8d5378ef08860a2ad3affe375d17dc12",
        "bddec8517d847133f9be5ec4af557b57e7997968023719713a7ca1f14b1fa713",
        "794b7ea0a698b06c93ad488ad9df6f19f47da6adde943bfa10564f078d85cfbe",
        "6556f85f1a9de3ad11eef017649b1cafd2054b0ae9192d79882c7b451a1326ba",
    ];
    if !OWN.contains(&digest) { return image; }
    let mut rgba = image.to_rgba8();
    let (mut left, mut top, mut right, mut bottom) = (rgba.width(), rgba.height(), 0, 0);
    for (x, y, pixel) in rgba.enumerate_pixels_mut() {
        if pixel[0] > 235 && pixel[1] > 235 && pixel[2] > 235 { pixel[3] = 0; }
        else { left = left.min(x); top = top.min(y); right = right.max(x); bottom = bottom.max(y); }
    }
    if right <= left || bottom <= top { return image; }
    DynamicImage::ImageRgba8(rgba).crop_imm(left, top, right - left + 1, bottom - top + 1)
}

pub(crate) fn normalize(path: &Path, square: bool) -> Option<(Vec<u8>, u32)> {
    let bytes = read_bounded(path)?;
    let digest = hash(&bytes);
    if stock_digest(&digest) { return None; }
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    let image = match extension.as_str() {
        "svg" => svg(&bytes), "icns" => icns(&bytes), _ => raster(&bytes),
    }?;
    let size = image.width().max(image.height());
    if square && image.width().min(image.height()) * 5 < size * 4 { return None; }
    let plate = pixels::tile(trim_app_frame(image, &digest));
    let mut output = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(plate).write_to(&mut output, ImageFormat::Png).ok()?;
    Some((output.into_inner(), size))
}


fn stock_digest(digest: &str) -> bool { STOCK.contains(&digest) }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn starter_art_is_rejected_by_content_not_filename() {
        assert!(stock_digest("2b8ad2d33455a8f736fc3a8ebf8f0bdea8848ad4c0db48a2833bd0f9cd775932"));
        assert!(!stock_digest(&hash(b"a hand drawn test picture")));
        assert!(stock_digest("1f3689f6374b0553996fdc99743799216703835070145d7f0e6ec11e6280139e"));
        assert!(stock_digest("69194785eef4323955af73b0c03362ac0804db056c2424f9715076cabc0ed103"));
        assert!(stock_digest("b5d93c8ec365c08b11bd006e46a46e227c681d30bb295af3d017573bfc752a83"));
        assert!(stock_digest("3dc10493b7de48a61de58f768f8a5708d3a44a068c148cedf0502b9b9b71ba5d"));
    }
}
