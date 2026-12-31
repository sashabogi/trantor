use super::*;
use crate::icon_image::{normalize, MAX_INPUT};
use image::{Rgba, RgbaImage};
use std::sync::atomic::{AtomicUsize, Ordering};

struct Repo(std::path::PathBuf);
impl Repo {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let root = std::env::temp_dir().join(format!("logo-test-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&root).unwrap();
        assert!(std::process::Command::new("git").arg("init").arg("-q").arg(&root).status().unwrap().success());
        Self(root)
    }
    fn file(&self, name: &str, bytes: &[u8]) {
        let path = self.0.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }
    fn png(&self, name: &str, side: u32) {
        self.file(name, &[]);
        RgbaImage::from_pixel(side, side, Rgba([30, 120, 180, 128])).save(self.0.join(name)).unwrap();
    }
}
impl Drop for Repo { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); } }

#[tokio::test]
async fn named_logo_wins_even_when_gitignored() {
    let r = Repo::new();
    r.file(".gitignore", b".trantor/\n");
    r.png(".trantor/logo.png", 256); r.png("app/icon.png", 512);
    let (bytes, path) = discover(&r.0).await.unwrap();
    assert_eq!(path, ".trantor/logo.png");
    let decoded = image::load_from_memory(&bytes).unwrap().to_rgba8();
    assert_eq!(decoded.dimensions(), (128, 128));
    assert_eq!(decoded.get_pixel(60, 60)[3], 255);
}

#[tokio::test]
async fn finds_app_router_old_list_and_direct_app_subfolder() {
    for path in ["app/icon.png", "app/apple-icon.png", "public/logo.png", "desktop/src-tauri/icons/128x128.png", "catalog/app/icon.png"] {
        let r = Repo::new(); r.file("catalog/package.json", b"{}"); r.png(path, 256);
        assert_eq!(discover(&r.0).await.unwrap().1, path);
    }
}

#[tokio::test]
async fn biggest_plain_appicon_wins_not_dark_or_tinted() {
    let r = Repo::new();
    let base = "native/Assets.xcassets/AppIcon.appiconset";
    r.file("native/App.xcodeproj/project.pbxproj", b"{}");
    for (file, side) in [("small.png", 32), ("large.png", 512), ("alternate.png", 1024)] { r.png(&format!("{base}/{file}"), side); }
    r.file(&format!("{base}/Contents.json"), br#"{"images":[{"filename":"small.png"},{"filename":"large.png"},{"filename":"alternate.png","appearances":[{"appearance":"luminosity","value":"dark"}]}]}"#);
    assert_eq!(discover(&r.0).await.unwrap().1, format!("{base}/large.png"));
}

#[tokio::test]
async fn square_brand_marks_beat_wordmarks_and_ignored_folders() {
    let r = Repo::new();
    for path in ["vendor/app/icon.png", "tests/AppIcon.appiconset/fake.png", "docs/logo.png", "build/app/icon.png"] { r.png(path, 128); }
    assert!(discover(&r.0).await.is_none());
    r.png("public/logos/square.png", 200);
    r.file("public/brand/wide.png", &[]);
    RgbaImage::from_pixel(400, 80, Rgba([20, 40, 60, 255])).save(r.0.join("public/brand/wide.png")).unwrap();
    assert_eq!(discover(&r.0).await.unwrap().1, "public/logos/square.png");
}

#[tokio::test]
async fn icns_is_decoded_and_normalized() {
    let r = Repo::new(); r.png("source.png", 256);
    let icon = icns::Image::read_png(std::io::BufReader::new(std::fs::File::open(r.0.join("source.png")).unwrap())).unwrap();
    let mut family = icns::IconFamily::new(); family.add_icon(&icon).unwrap();
    family.write(std::fs::File::create(r.0.join("App.icns")).unwrap()).unwrap();
    assert_eq!(discover(&r.0).await.unwrap().1, "App.icns");
}

#[test]
fn a_three_megabyte_image_becomes_a_small_png() {
    let r = Repo::new();
    let mut state = 19u32;
    let image = RgbaImage::from_fn(1024, 1024, |_, _| {
        state = state.wrapping_mul(1664525).wrapping_add(1013904223);
        Rgba(state.to_be_bytes())
    });
    image.save(r.0.join("large.png")).unwrap();
    assert!(std::fs::metadata(r.0.join("large.png")).unwrap().len() > 3 * 1024 * 1024);
    let (png, _) = normalize(&r.0.join("large.png"), false).unwrap();
    assert!(png.len() < 96 * 1024);
    assert_eq!(image::load_from_memory(&png).unwrap().width(), 128);
}

#[test]
fn svg_is_pixels_and_broken_or_unbounded_files_are_refused() {
    let r = Repo::new();
    r.file("logo.svg", br##"<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" fill="#123456"/></svg>"##);
    let (png, _) = normalize(&r.0.join("logo.svg"), true).unwrap();
    assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
    r.file("broken.png", b"not an image"); assert!(normalize(&r.0.join("broken.png"), false).is_none());
    r.file("huge.svg", br#"<svg xmlns="http://www.w3.org/2000/svg" width="10000" height="10000"/>"#);
    assert!(normalize(&r.0.join("huge.svg"), false).is_none());
    let file = std::fs::File::create(r.0.join("huge.png")).unwrap(); file.set_len(MAX_INPUT + 1).unwrap();
    assert!(normalize(&r.0.join("huge.png"), false).is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn symlink_outside_project_is_not_a_logo() {
    let outside = Repo::new(); outside.png("picture.png", 128);
    let r = Repo::new(); std::fs::create_dir(r.0.join(".trantor")).unwrap();
    std::os::unix::fs::symlink(outside.0.join("picture.png"), r.0.join(".trantor/logo.png")).unwrap();
    assert!(discover(&r.0).await.is_none());
}

#[tokio::test]
async fn desktop_icon_beats_phone_but_explicit_logo_beats_both() {
    let r = Repo::new();
    r.png("phone/Assets.xcassets/AppIcon.appiconset/icon.png", 512);
    r.png("desktop/src-tauri/icons/128x128.png", 128);
    assert_eq!(discover(&r.0).await.unwrap().1, "desktop/src-tauri/icons/128x128.png");
    r.png(".trantor/logo.png", 128);
    assert_eq!(discover(&r.0).await.unwrap().1, ".trantor/logo.png");
}

#[test]
fn clear_margins_are_cropped_and_rounded_tiles_have_no_plate() {
    let r = Repo::new();
    let image = RgbaImage::from_fn(200, 200, |x, y| {
        let dx = x.abs_diff(100); let dy = y.abs_diff(100);
        if dx < 60 && dy < 60 && (dx < 45 || dy < 45 || (dx - 45).pow(2) + (dy - 45).pow(2) < 225) {
            Rgba([45, 100, 190, 255])
        } else { Rgba([0, 0, 0, 0]) }
    });
    image.save(r.0.join("rounded.png")).unwrap();
    let (png, _) = normalize(&r.0.join("rounded.png"), false).unwrap();
    let tile = image::load_from_memory(&png).unwrap().to_rgba8();
    assert_eq!(tile.get_pixel(64, 1)[0], 45, "clear margins should not shrink the tile");
    assert_eq!(tile.get_pixel(0, 0)[3], 0, "rounded corners should have no added plate");
}

#[test]
fn loose_marks_choose_a_dark_plate_unless_contrast_needs_light() {
    let r = Repo::new();
    for (name, color, plate) in [("bright", [220, 180, 80, 255], [31, 32, 48, 255]), ("dark", [10, 25, 70, 255], [224, 228, 234, 255])] {
        RgbaImage::from_fn(200, 200, |x, y| {
            if x.abs_diff(100) < 15 || y.abs_diff(100) < 15 { Rgba(color) } else { Rgba([0, 0, 0, 0]) }
        }).save(r.0.join(format!("{name}.png"))).unwrap();
        let (png, _) = normalize(&r.0.join(format!("{name}.png")), false).unwrap();
        let tile = image::load_from_memory(&png).unwrap().to_rgba8();
        assert_eq!(tile.get_pixel(0, 0).0, plate);
    }
}

fn drawn_mark(side: u32, margin: u32, diagonal: bool, color: [u8; 3], noise: bool, plate: bool) -> RgbaImage {
    RgbaImage::from_fn(side, side, |x, y| {
        let span = (side - 2 * margin) as f64;
        let u = (x as f64 - margin as f64) / span;
        let v = (y as f64 - margin as f64) / span;
        let inside = (0.0..1.0).contains(&u) && (0.0..1.0).contains(&v);
        let mark = if diagonal { (u - v).abs() < 0.16 || (u + v - 1.0).abs() < 0.16 }
            else { (u - 0.5).abs() < 0.16 || (v - 0.5).abs() < 0.16 };
        if inside && mark {
            let n = if noise { ((x * 17 + y * 11) % 7) as i16 - 3 } else { 0 };
            Rgba([color[0].saturating_add_signed(n as i8), color[1].saturating_add_signed(n as i8), color[2].saturating_add_signed(n as i8), 255])
        } else if plate { Rgba([31, 32, 48, 255]) } else { Rgba([0, 0, 0, 0]) }
    })
}

#[test]
fn fingerprints_keep_shape_and_colour_but_ignore_export_size_margin_noise_and_plate() {
    use crate::icon_image::{fingerprint, hash};
    let r = Repo::new();
    let cases = [
        ("small", 200, 30, false, [220, 180, 80], false, false),
        ("large", 512, 140, false, [220, 180, 80], true, false),
        ("plate", 512, 80, false, [220, 180, 80], false, true),
        ("shape", 200, 30, true, [220, 180, 80], false, true),
        ("colour", 200, 30, false, [20, 60, 190], false, false),
    ];
    let pictures: Vec<_> = cases.into_iter().map(|(name, side, margin, diagonal, colour, noise, plate)| {
        let path = r.0.join(format!("{name}.png"));
        drawn_mark(side, margin, diagonal, colour, noise, plate).save(&path).unwrap();
        normalize(&path, false).unwrap().0
    }).collect();
    let first = fingerprint(&pictures[0]);
    assert_eq!(first.len(), 1024);
    for (i, png) in pictures.iter().enumerate().skip(1) {
        assert_ne!(hash(&pictures[0]), hash(png), "fixtures must have different PNG hashes");
        let other = fingerprint(png);
        let rmse = (first.iter().zip(other).map(|(a, b)| (*a as f64 - b as f64).powi(2)).sum::<f64>() / 1024.0).sqrt() / 255.0;
        println!("picture {i}: RMSE {rmse:.4}");
        if i < 3 { assert!(rmse < 0.12, "same picture {i}: RMSE {rmse}"); }
        else { assert!(rmse >= 0.12, "different picture {i}: RMSE {rmse}"); }
    }
}
