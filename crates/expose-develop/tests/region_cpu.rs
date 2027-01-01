//! CPU tests of the develop of one region of the output.

#![allow(clippy::expect_used, reason = "tests panic on failure")]

mod common;

use common::{all_stages_settings, crop, masks, rect, sharpening};
use expose_core::CoreError;
use expose_core::buffer::{Rect, WorkingImage};
use expose_core::develop::DevelopSettings;
use expose_develop::{DevelopError, Pipeline, SHARPEN_MARGIN, SourceInfo};

/// An image with strong detail in all places: a coarse checkerboard with a
/// pseudo-random gray level for each pixel, and a small color change.
fn busy_image(width: u32, height: u32) -> WorkingImage {
    let pixels = (0..height)
        .flat_map(|y| (0..width).map(move |x| (x, y)))
        .map(|(x, y)| {
            let hash = (x.wrapping_mul(374_761_393) ^ y.wrapping_mul(668_265_263))
                .wrapping_mul(1_274_126_177);
            let noise = f32::from(u8::try_from(hash >> 24).unwrap_or(0)) / 255.0;
            // The coarse blocks keep a gradient after the blur, so the edge
            // mask of the sharpening is not 0.
            let block = if (x / 13 + y / 13) % 2 == 0 { 0.6 } else { 0.0 };
            let level = 0.4 * noise + block;
            [
                0.05 + 0.8 * level,
                0.05 + 0.7 * level,
                0.1 + 0.5 * level,
                1.0,
            ]
        })
        .collect();
    WorkingImage::from_pixels(width, height, pixels).expect("image")
}

fn pipeline(settings: &DevelopSettings) -> Pipeline {
    Pipeline::new(settings, &SourceInfo::RENDERED).expect("pipeline")
}

/// Develops `region` of the output from the full source: grows the region by
/// `margin`, runs the stages, and cuts the margin off.
fn develop_region(
    settings: &DevelopSettings,
    image: &WorkingImage,
    region: Rect,
    margin: u32,
    pixel_scale: f32,
) -> WorkingImage {
    let pipeline = pipeline(settings);
    let source = (image.width(), image.height());
    let output = pipeline
        .output_size(image.width(), image.height())
        .expect("output size");
    let left = region.x.saturating_sub(margin);
    let top = region.y.saturating_sub(margin);
    let right = (region.x + region.width + margin).min(output.0);
    let bottom = (region.y + region.height + margin).min(output.1);
    let grown = Rect::new(left, top, right - left, bottom - top);
    let input = pipeline
        .develop_region_input(image, grown)
        .expect("region input");
    assert_eq!((input.width(), input.height()), (grown.width, grown.height));
    pipeline
        .develop_region_cpu(input, source, grown, pixel_scale)
        .expect("develop")
        .crop(Rect::new(
            region.x - left,
            region.y - top,
            region.width,
            region.height,
        ))
        .expect("cut")
}

fn max_difference(a: &WorkingImage, b: &WorkingImage) -> f32 {
    assert_eq!((a.width(), a.height()), (b.width(), b.height()));
    a.as_slice()
        .iter()
        .zip(b.as_slice())
        .map(|(x, y)| (x - y).abs())
        .fold(0.0, f32::max)
}

/// Regions at the corners and in the middle of a `w` x `h` output.
fn regions(w: u32, h: u32) -> [Rect; 5] {
    let (rw, rh) = (23, 17);
    [
        Rect::new(0, 0, rw, rh),
        Rect::new(w - rw, 0, rw, rh),
        Rect::new(0, h - rh, rw, rh),
        Rect::new(w - rw, h - rh, rw, rh),
        Rect::new((w - rw) / 2, (h - rh) / 2, rw, rh),
    ]
}

#[test]
fn sharpen_margin_is_sufficient() {
    let image = busy_image(120, 96);
    let mut strong = sharpening(150.0, 5.0);
    strong.radius = 3.0;
    let straight = DevelopSettings {
        sharpening: strong,
        ..DevelopSettings::default()
    };
    let turned = DevelopSettings {
        crop: crop(rect(0.1, 0.1, 0.8, 0.8), 4.0, true, false),
        ..straight.clone()
    };
    let mut toned = all_stages_settings();
    toned.sharpening = straight.sharpening.clone();
    let masked = DevelopSettings {
        masks: masks(3),
        ..toned.clone()
    };
    for settings in [&straight, &turned, &toned, &masked] {
        // 1.0 is the full-size scale. 2.0 gives the largest possible blur
        // (`MAX_SIGMA`), which needs all of the margin.
        for scale in [1.0, 2.0] {
            let full = pipeline(settings)
                .develop_cpu(&image, scale)
                .expect("full develop");
            for region in regions(full.width(), full.height()) {
                let expected = full.crop(region).expect("crop");
                let out = develop_region(settings, &image, region, SHARPEN_MARGIN, scale);
                let difference = max_difference(&out, &expected);
                assert!(difference < 1e-5, "{region:?} at {scale}: {difference}");
                // The test can find a margin that is too small.
                let bad = develop_region(settings, &image, region, 4, scale);
                assert!(max_difference(&bad, &expected) > 1e-4, "{region:?}");
            }
        }
    }
}

#[test]
fn region_input_follows_the_geometry_switch() {
    let image = busy_image(60, 40);
    let region = Rect::new(30, 20, 30, 20);
    let settings = DevelopSettings {
        crop: crop(rect(0.0, 0.0, 0.5, 0.5), 0.0, true, false),
        ..DevelopSettings::default()
    };
    let mut p = pipeline(&settings);
    // The output is 30 x 20, so the region is outside it.
    assert!(matches!(
        p.develop_region_input(&image, region),
        Err(DevelopError::Core(CoreError::InvalidRect { .. }))
    ));
    let expected = image.crop(region).expect("crop");
    // Geometry off: the region of the source.
    p.set_apply_geometry(false);
    let out = p.develop_region_input(&image, region).expect("input");
    assert_eq!(out.as_slice(), expected.as_slice());
    // No geometry in the settings: the same.
    let p = pipeline(&DevelopSettings::default());
    let out = p.develop_region_input(&image, region).expect("input");
    assert_eq!(out.as_slice(), expected.as_slice());
    assert!(
        p.develop_region_input(&image, Rect::new(31, 0, 30, 1))
            .is_err()
    );
}
