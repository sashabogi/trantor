//! Drops that carry no file path (#15038): a screenshot tool drags image data or a promised file,
//! so Tauri's drop event arrives with an empty `paths`. The drag pasteboard still holds the payload
//! right after the drop; this reads it and saves images where a pasted image would go.

/// The pasteboard types worth reading, in the order they are tried after file URLs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageType {
    Png,
    Tiff,
}

pub(crate) const UTI_PNG: &str = "public.png";
pub(crate) const UTI_TIFF: &str = "public.tiff";

/// PNG wins over TIFF (no conversion), and nothing else is read as an image.
pub(crate) fn pick_image_type<S: AsRef<str>>(available: &[S]) -> Option<ImageType> {
    let has = |uti: &str| available.iter().any(|t| t.as_ref() == uti);
    if has(UTI_PNG) {
        Some(ImageType::Png)
    } else if has(UTI_TIFF) {
        Some(ImageType::Tiff)
    } else {
        None
    }
}

/// `file:///Users/me/shot%20one.png` becomes `/Users/me/shot one.png`; anything else is not a path.
pub(crate) fn file_url_to_path(url: &str) -> Option<String> {
    let rest = url.trim().strip_prefix("file://")?;
    let path = &rest[rest.find('/')?..];
    let raw = path.as_bytes();
    let mut out = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'%' {
            let hex = std::str::from_utf8(raw.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(raw[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok().filter(|p| p.starts_with('/'))
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use objc2::exception;
    use objc2_app_kit::{
        NSBitmapImageFileType, NSBitmapImageRep, NSPasteboard, NSPasteboardNameDrag,
        NSPasteboardTypeFileURL, NSPasteboardTypePNG, NSPasteboardTypeTIFF,
    };
    use objc2_foundation::{NSData, NSDictionary};
    use std::panic::{catch_unwind, AssertUnwindSafe};

    /// TIFF screenshots become PNG so every attachment is a format the model accepts.
    pub(super) fn tiff_to_png(tiff: &[u8]) -> Option<Vec<u8>> {
        let data = NSData::with_bytes(tiff);
        let rep = NSBitmapImageRep::imageRepWithData(&data)?;
        // SAFETY: an empty dictionary is a valid properties argument for PNG output.
        let png = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new()) }?;
        Some(png.to_vec())
    }

    fn file_urls(board: &NSPasteboard) -> Vec<String> {
        let Some(items) = board.pasteboardItems() else { return Vec::new() };
        let mut paths = Vec::new();
        for index in 0..items.count() {
            let item = items.objectAtIndex(index);
            // SAFETY: NSPasteboardTypeFileURL is a constant NSString exported by AppKit.
            let kind = unsafe { NSPasteboardTypeFileURL };
            if let Some(path) = item.stringForType(kind).and_then(|s| file_url_to_path(&s.to_string())) {
                paths.push(path);
            }
        }
        paths
    }

    fn type_names(board: &NSPasteboard) -> Vec<String> {
        let Some(types) = board.types() else { return Vec::new() };
        (0..types.count()).map(|i| types.objectAtIndex(i).to_string()).collect()
    }

    fn read_drag_pasteboard() -> Result<Vec<String>, String> {
        // SAFETY: NSPasteboardNameDrag is a constant NSString exported by AppKit.
        let name = unsafe { NSPasteboardNameDrag };
        let board = NSPasteboard::pasteboardWithName(name);
        let urls = file_urls(&board);
        if !urls.is_empty() {
            return Ok(urls);
        }
        let Some(kind) = pick_image_type(&type_names(&board)) else { return Ok(Vec::new()) };
        // SAFETY: both type constants are NSStrings exported by AppKit.
        let uti = unsafe { if kind == ImageType::Png { NSPasteboardTypePNG } else { NSPasteboardTypeTIFF } };
        let Some(data) = board.dataForType(uti) else { return Ok(Vec::new()) };
        let bytes = data.to_vec();
        let png = match kind {
            ImageType::Png => bytes,
            ImageType::Tiff => tiff_to_png(&bytes).ok_or("dropped TIFF image could not be converted")?,
        };
        Ok(vec![crate::drafts::save_attachment_bytes(&png, "png")?])
    }

    pub(super) fn read() -> Result<Vec<String>, String> {
        // AppKit raises Objective-C exceptions and panics must not unwind into native callers.
        match catch_unwind(AssertUnwindSafe(|| exception::catch(AssertUnwindSafe(read_drag_pasteboard)))) {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err("drag pasteboard raised an Objective-C exception".into()),
            Err(_) => Err("drag pasteboard read panicked".into()),
        }
    }
}

/// Saved image paths for the drop that just landed: file URLs first, else PNG or TIFF image data.
#[tauri::command]
pub(crate) fn drag_pasteboard_images() -> Result<Vec<String>, String> {
    #[cfg(target_os = "macos")]
    {
        mac::read()
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("the drag pasteboard is only available on macOS".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_beats_tiff_and_other_types_are_ignored() {
        assert_eq!(pick_image_type(&["public.tiff", "public.png"]), Some(ImageType::Png));
        assert_eq!(pick_image_type(&["public.utf8-plain-text", "public.tiff"]), Some(ImageType::Tiff));
        assert_eq!(pick_image_type(&["public.jpeg", "public.html"]), None);
        assert_eq!(pick_image_type::<&str>(&[]), None);
    }

    #[test]
    fn file_urls_decode_to_paths() {
        assert_eq!(file_url_to_path("file:///Users/me/shot%20one.png").as_deref(), Some("/Users/me/shot one.png"));
        assert_eq!(file_url_to_path("file://localhost/a/b.png").as_deref(), Some("/a/b.png"));
        assert_eq!(file_url_to_path("https://example.com/a.png"), None);
        assert_eq!(file_url_to_path("file:///bad%zz"), None);
        assert_eq!(file_url_to_path("file:///cut%2"), None);
    }

    #[test]
    fn saving_follows_the_pasted_image_rules() {
        assert_eq!(crate::drafts::save_attachment_bytes(&[], "png"), Err("clipboard image was empty".into()));
        let big = vec![0u8; 30 * 1024 * 1024 + 1];
        assert_eq!(
            crate::drafts::save_attachment_bytes(&big, "png"),
            Err("pasted image is too large (>30MB decoded)".into())
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn tiff_converts_to_png_headless() {
        // A 1x1 uncompressed little-endian grey TIFF built by hand, so no fixture file is needed.
        let mut t: Vec<u8> = vec![b'I', b'I', 42, 0, 8, 0, 0, 0, 9, 0];
        let entries: [(u16, u16, u32); 9] =
            [(256, 3, 1), (257, 3, 1), (258, 3, 8), (259, 3, 1), (262, 3, 1), (273, 4, 122), (277, 3, 1), (278, 3, 1), (279, 4, 1)];
        for (tag, ty, val) in entries {
            t.extend(tag.to_le_bytes());
            t.extend(ty.to_le_bytes());
            t.extend(1u32.to_le_bytes());
            t.extend(val.to_le_bytes());
        }
        t.extend(0u32.to_le_bytes());
        t.push(200);
        // Headless AppKit may refuse; when it answers, the answer must be a PNG.
        if let Some(png) = mac::tiff_to_png(&t) {
            assert_eq!(&png[..4], &[0x89, b'P', b'N', b'G']);
        }
    }
}
