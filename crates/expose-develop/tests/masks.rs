//! Tests of the local masks in the full develop, on the CPU and the GPU. The
//! GPU tests skip (print a message and pass) when the machine has no GPU
//! adapter.

#![allow(
    clippy::expect_used,
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "tests panic on failure and use small sizes"
)]

mod common;

use common::{all_stages_settings, crop, masks, rect, smooth_image, test_image};
use expose_core::CoreError;
use expose_core::buffer::{Rect, WorkingImage};
use expose_core::develop::{
    BasicTone, DevelopSettings, LinearGradient, Mask, MaskAdjustments, MaskShape, RadialGradient,
};
use expose_develop::{
    DevelopError, DevelopTargets, Pipeline, SourceInfo, Stage, downsample_area, max_inscribed_rect,
};
use expose_gpu::{GpuContext, GpuContextOptions, GpuError, GpuImage, ImageFormat};

/// Relative tolerance (absolute below magnitude 1), as in the other tests of
/// the full develop.
const TOLERANCE: f32 = 1e-4;

fn context() -> Option<GpuContext> {
    match pollster::block_on(GpuContext::new(GpuContextOptions::default())) {
        Ok(ctx) => Some(ctx),
        Err(GpuError::NoAdapter(reason)) => {
            eprintln!("SKIPPED: no GPU adapter ({reason})");
            None
        }
        Err(error) => panic!("GPU context creation failed: {error}"),
    }
}

fn pipeline(settings: &DevelopSettings) -> Pipeline {
    Pipeline::new(settings, &SourceInfo::RENDERED).expect("pipeline")
}

fn with_masks(masks: Vec<Mask>) -> DevelopSettings {
    DevelopSettings {
        masks,
        ..DevelopSettings::default()
    }
}

fn develop(settings: &DevelopSettings, image: &WorkingImage) -> WorkingImage {
    pipeline(settings).develop_cpu(image, 1.0).expect("develop")
}

fn bits(image: &WorkingImage) -> Vec<u32> {
    image.as_slice().iter().map(|v| v.to_bits()).collect()
}

fn max_error(actual: &WorkingImage, expected: &WorkingImage) -> f32 {
    assert_eq!(
        (actual.width(), actual.height()),
        (expected.width(), expected.height())
    );
    actual
        .as_slice()
        .iter()
        .zip(expected.as_slice())
        .map(|(a, e)| (a - e).abs() / e.abs().max(1.0))
        .fold(0.0, f32::max)
}

/// A mask that selects the full photo with weight 1.
fn full_mask(id: u32, adjustments: MaskAdjustments) -> Mask {
    Mask {
        id,
        shapes: vec![MaskShape::Radial(RadialGradient {
            center: [2.0, 2.0],
            radius: [0.01, 0.01],
            feather: 0.0,
            invert: true,
            ..RadialGradient::default()
        })],
        adjustments,
        ..Mask::default()
    }
}

/// Masks that have no effect, each for a different reason.
fn inactive_masks() -> Vec<Mask> {
    let active = masks(1).remove(0);
    let equal_points = MaskShape::Linear(LinearGradient {
        start: [0.4, 0.4],
        end: [0.4, 0.4],
        invert: true,
    });
    vec![
        Mask {
            id: 1,
            enabled: false,
            ..active.clone()
        },
        Mask {
            id: 2,
            shapes: Vec::new(),
            ..active.clone()
        },
        Mask {
            id: 3,
            adjustments: MaskAdjustments::default(),
            ..active.clone()
        },
        Mask {
            id: 4,
            shapes: vec![equal_points],
            ..active
        },
    ]
}

#[test]
fn inactive_masks_are_skipped() {
    let image = test_image();
    let p = pipeline(&with_masks(inactive_masks()));
    assert!(p.is_identity() && !p.has_masks());
    let out = p.develop_cpu(&image, 1.0).expect("develop");
    assert_eq!(bits(&out), bits(&image));

    let plain = all_stages_settings();
    let mut extended = plain.clone();
    extended.masks = inactive_masks();
    assert_eq!(pipeline(&extended).stages(), pipeline(&plain).stages());
    assert_eq!(
        bits(&develop(&extended, &image)),
        bits(&develop(&plain, &image))
    );
}

#[test]
fn masks_are_stages_before_sharpening_and_not_tone_stages() {
    let mut settings = all_stages_settings();
    settings.masks = masks(2);
    let p = pipeline(&settings);
    let count = p.stages().len();
    assert!(matches!(p.stages()[count - 4], Stage::ToneCurve { .. }));
    assert_eq!(
        p.stages()[count - 3..count - 1],
        [Stage::Mask { id: 1 }, Stage::Mask { id: 2 }]
    );
    assert!(matches!(p.stages()[count - 1], Stage::Sharpen { .. }));

    let image = test_image();
    let p = pipeline(&with_masks(masks(1)));
    assert!(!p.is_identity() && p.has_masks() && p.tone_is_identity());
    assert_eq!(bits(&p.render_cpu(&image)), bits(&image));
    let out = p.develop_cpu(&image, 1.0).expect("develop");
    assert_ne!(bits(&out), bits(&image));
    let owned = p.develop_cpu_owned(image, 1.0).expect("develop");
    assert_eq!(bits(&owned), bits(&out));
}

#[test]
fn masks_run_in_list_order() {
    let image = smooth_image(20, 12);
    let brighter = BasicTone {
        exposure: 2.0,
        ..BasicTone::default()
    };
    let darker_highlights = BasicTone {
        highlights: -100.0,
        contrast: 50.0,
        ..BasicTone::default()
    };
    let as_mask = |id, tone: &BasicTone| {
        full_mask(
            id,
            MaskAdjustments {
                exposure: tone.exposure,
                highlights: tone.highlights,
                contrast: tone.contrast,
                ..MaskAdjustments::default()
            },
        )
    };
    let global = |tone: &BasicTone, image: &WorkingImage| {
        develop(
            &DevelopSettings {
                tone: tone.clone(),
                ..DevelopSettings::default()
            },
            image,
        )
    };
    // At full weight, a mask does the same as the global stages.
    let a_then_b = global(&darker_highlights, &global(&brighter, &image));
    let b_then_a = global(&brighter, &global(&darker_highlights, &image));
    let a = as_mask(7, &brighter);
    let b = as_mask(3, &darker_highlights);
    let out = develop(&with_masks(vec![a.clone(), b.clone()]), &image);
    assert_eq!(bits(&out), bits(&a_then_b));
    let out = develop(&with_masks(vec![b, a]), &image);
    assert_eq!(bits(&out), bits(&b_then_a));
    assert!(max_error(&a_then_b, &b_then_a) > 0.01);
}

#[test]
fn mask_stays_on_the_subject() {
    let (w, h) = (200, 120);
    // A constant image: the result shows only the mask weight.
    let image = WorkingImage::new_filled(w, h, [0.2, 0.2, 0.2, 1.0]).expect("image");
    let plain = develop(&with_masks(masks(2)), &image);
    let spread = plain.as_slice().iter().fold(0.0_f32, |m, v| m.max(*v));
    assert!(spread > 0.25, "the masks must have an effect");

    for (angle, flip_h, flip_v) in [
        (0.0, false, false),
        (0.0, true, false),
        (0.0, false, true),
        (9.0, false, false),
        (-20.0, true, true),
    ] {
        let area = if angle == 0.0 {
            rect(0.2, 0.1, 0.6, 0.7)
        } else {
            max_inscribed_rect(w, h, angle, None).expect("rect")
        };
        let settings = DevelopSettings {
            crop: crop(area, angle, flip_h, flip_v),
            ..with_masks(masks(2))
        };
        let mut p = pipeline(&settings);
        let geometry = p.geometry(w, h).expect("geometry");
        let out = p.develop_cpu(&image, 1.0).expect("develop");
        for y in 0..out.height() {
            for x in 0..out.width() {
                let (sx, sy) = geometry.source_position(x, y);
                let source = plain
                    .pixel((sx as u32).min(w - 1), (sy as u32).min(h - 1))
                    .expect("pixel");
                let actual = out.pixel(x, y).expect("pixel");
                // With an angle, the source point is up to half a pixel from
                // the pixel center, so the weight is a little different.
                let limit = if angle == 0.0 { 1e-5 } else { 0.02 };
                for c in 0..3 {
                    assert!(
                        (actual[c] - source[c]).abs() < limit,
                        "angle {angle}, ({x}, {y}): {actual:?} and {source:?}"
                    );
                }
            }
        }
        // The crop tool: the full photo with the same mask position.
        p.set_apply_geometry(false);
        let out = p.develop_cpu(&image, 1.0).expect("develop");
        assert_eq!(bits(&out), bits(&plain));
    }
}

#[test]
fn preview_agrees_with_the_full_size() {
    let image = smooth_image(600, 400);
    let settings = with_masks(masks(3));
    let full = develop(&settings, &image);
    let small = downsample_area(&image, 150).expect("downsample");
    let preview = develop(&settings, &small);
    let expected = downsample_area(&full, 150).expect("downsample");
    let error = max_error(&preview, &expected);
    assert!(error < 0.01, "{error}");
}

/// The corners and the middle of a `w` x `h` output.
fn regions(w: u32, h: u32) -> [Rect; 3] {
    [
        Rect::new(0, 0, 21, 13),
        Rect::new(w - 21, h - 13, 21, 13),
        Rect::new(w / 3, h / 4, 21, 13),
    ]
}

/// Masks with a crop, an angle, and a flip. No sharpening, so a region needs
/// no margin.
fn turned_settings() -> DevelopSettings {
    let mut settings = all_stages_settings();
    settings.sharpening.amount = 0.0;
    settings.masks = masks(9);
    settings
}

#[test]
fn cpu_region_is_the_same_area_of_the_full_develop() {
    let image = smooth_image(90, 60);
    let p = pipeline(&turned_settings());
    let full = p.develop_cpu(&image, 1.0).expect("develop");
    for region in regions(full.width(), full.height()) {
        let input = p.develop_region_input(&image, region).expect("input");
        let out = p
            .develop_region_cpu(input, (90, 60), region, 1.0)
            .expect("region");
        let expected = full.crop(region).expect("crop");
        assert_eq!(bits(&out), bits(&expected), "{region:?}");
    }
    let input = WorkingImage::new(5, 5).expect("image");
    assert!(matches!(
        p.develop_region_cpu(input.clone(), (90, 60), Rect::new(0, 0, 6, 5), 1.0),
        Err(DevelopError::SizeMismatch { .. })
    ));
    assert!(matches!(
        p.develop_region_cpu(input, (90, 60), Rect::new(full.width(), 0, 5, 5), 1.0),
        Err(DevelopError::Core(CoreError::InvalidRect { .. }))
    ));
}

fn upload(ctx: &GpuContext, image: &WorkingImage) -> GpuImage {
    pollster::block_on(GpuImage::from_rgba_f32(
        ctx,
        image.width(),
        image.height(),
        ImageFormat::Rgba32Float,
        image.as_slice(),
    ))
    .expect("upload")
}

fn read(ctx: &GpuContext, image: &GpuImage) -> WorkingImage {
    let data = pollster::block_on(image.read_rgba_f32(ctx)).expect("read");
    WorkingImage::from_interleaved(image.width(), image.height(), &data).expect("image")
}

#[test]
fn gpu_matches_cpu() {
    let Some(ctx) = context() else { return };
    // Tone sliders in each mask: this needs the largest number of passes.
    let mut all_tone = masks(32);
    for mask in &mut all_tone {
        mask.adjustments.whites = 5.0;
    }
    for list in [masks(1), masks(2), masks(32), all_tone] {
        let count = list.len();
        let mut all = all_stages_settings();
        all.masks.clone_from(&list);
        let cases = [
            (with_masks(list), test_image()),
            (all, smooth_image(61, 43)),
        ];
        for (settings, image) in cases {
            let p = pipeline(&settings);
            let cpu = p.develop_cpu(&image, 1.0).expect("CPU develop");
            let gpu =
                pollster::block_on(p.develop_image_gpu(&ctx, &image, 1.0)).expect("GPU develop");
            let error = max_error(&gpu, &cpu);
            eprintln!("{count} masks: error {error:e}");
            assert!(error <= TOLERANCE, "{count} masks: {error}");
        }
    }
}

#[test]
fn gpu_region_matches_the_full_develop() {
    let Some(ctx) = context() else { return };
    let image = smooth_image(90, 60);
    let p = pipeline(&turned_settings());
    let full = p.develop_cpu(&image, 1.0).expect("develop");
    let mut targets = DevelopTargets::new();
    for region in regions(full.width(), full.height()) {
        let input = upload(
            &ctx,
            &p.develop_region_input(&image, region).expect("input"),
        );
        let out = pollster::block_on(p.develop_gpu_region(
            &ctx,
            &input,
            (90, 60),
            region,
            1.0,
            &mut targets,
        ))
        .expect("region");
        let error = max_error(&read(&ctx, out), &full.crop(region).expect("crop"));
        assert!(error <= TOLERANCE, "{region:?}: {error}");
    }
}

#[test]
fn mask_images_are_made_only_when_necessary() {
    let Some(ctx) = context() else { return };
    let input = upload(&ctx, &smooth_image(33, 21));
    let allocations = |masks: Vec<Mask>| {
        let mut targets = DevelopTargets::new();
        let p = pipeline(&with_masks(masks));
        for _ in 0..2 {
            pollster::block_on(p.develop_gpu(&ctx, &input, 1.0, &mut targets)).expect("develop");
        }
        targets.allocation_count()
    };
    // The copy pass of an identity pipeline.
    assert_eq!(allocations(inactive_masks()), 1);
    // One mask pass, and no tone pass.
    assert_eq!(allocations(masks(1)), 1);
    // 22 masks with a LUT: more than one pass, two images.
    assert_eq!(allocations(masks(32)), 2);
}
