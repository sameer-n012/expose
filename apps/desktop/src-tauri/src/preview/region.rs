//! One region of the full-resolution develop result (for the 1:1 zoom).
//!
//! # Steps
//!
//! 1. [`place_region`] limits the wanted size to the output size and moves
//!    the region so that it is inside the output.
//! 2. When sharpening is active, [`grow_region`] adds
//!    [`SHARPEN_MARGIN`] pixels on each side. The later cut removes them, so
//!    the region has no visible border.
//! 3. The CPU makes the geometry result of the grown region from the
//!    full-size source ([`Pipeline::develop_region_input`]).
//! 4. The GPU runs the other stages at the pixel scale 1.0
//!    ([`Pipeline::develop_gpu_region`]; it knows the position of the region,
//!    which the local masks need) and the display encode ([`RegionView`]).
//! 5. The read-back goes into the body, without the margin.
//!
//! # Body
//!
//! | Offset | Size | Content                                        |
//! | ------ | ---- | ---------------------------------------------- |
//! | 0      | 4    | `x`: left edge of the region in result pixels  |
//! | 4      | 4    | `y`: top edge of the region in result pixels   |
//! | 8      | 4    | Width of the region                            |
//! | 12     | 4    | Height of the region                           |
//! | 16     | 4    | Width of the full develop result               |
//! | 20     | 4    | Height of the full develop result              |
//! | 24     | n    | RGBA8 pixels, row-major, no row padding        |
//!
//! All numbers are little-endian `u32`. `n = width * height * 4`. The UI has
//! its own parser. Keep the two in sync.

use expose_core::buffer::{Rect, WorkingImage};
use expose_core::develop::DevelopSettings;
use expose_develop::{
    DevelopError, DevelopTargets, DisplayEncoder, DisplaySpace, Pipeline, SHARPEN_MARGIN,
};
use expose_gpu::{GpuContext, GpuImage, ImageFormat};

use super::engine::{PreviewError, SessionId};

/// The size of the region header in bytes.
pub const REGION_HEADER_BYTES: usize = 24;

/// The largest region side that a caller can request, in pixels. A region
/// with the sharpening margin on both sides then fits the texture size that
/// each GPU supports (8192).
pub const MAX_REGION_SIDE: u32 = 8192 - 2 * SHARPEN_MARGIN;

/// One request for a region of the full-resolution develop result.
#[derive(Debug, Clone, PartialEq)]
pub struct RegionRequest {
    /// The session. It must keep the original (see
    /// [`super::OpenRequest::keep_original`]).
    pub session: SessionId,
    /// The develop settings.
    pub settings: DevelopSettings,
    /// The wanted center `(x, y)` in `0..=1` of the develop result (after
    /// flip, straighten, and crop).
    pub center: (f64, f64),
    /// The wanted size `(width, height)` in result pixels, each side in
    /// `1..=`[`MAX_REGION_SIDE`].
    pub size: (u32, u32),
}

/// One rendered region.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegionFrame {
    /// The real region in result pixels.
    pub region: Rect,
    /// The size of the full develop result at full resolution.
    pub output: (u32, u32),
    /// The header and the RGBA8 pixels (see the module docs).
    pub body: Vec<u8>,
}

/// Returns the real region for a wanted center and size: the size is limited
/// to `output`, and the region moves so that it is inside `output`.
///
/// # Errors
///
/// [`PreviewError::InvalidRegion`] when the center is not finite or not in
/// `0..=1`, or a side is not in `1..=`[`MAX_REGION_SIDE`].
pub fn place_region(
    output: (u32, u32),
    center: (f64, f64),
    size: (u32, u32),
) -> Result<Rect, PreviewError> {
    // `contains` is false for NaN.
    if !(0.0..=1.0).contains(&center.0) || !(0.0..=1.0).contains(&center.1) {
        return Err(PreviewError::InvalidRegion(format!(
            "the center ({}, {}) is not in 0..=1",
            center.0, center.1
        )));
    }
    if [size.0, size.1]
        .iter()
        .any(|side| !(1..=MAX_REGION_SIDE).contains(side))
    {
        return Err(PreviewError::InvalidRegion(format!(
            "the size {}x{} is not in 1..={MAX_REGION_SIDE}",
            size.0, size.1
        )));
    }
    let (x, width) = place_axis(output.0, center.0, size.0);
    let (y, height) = place_axis(output.1, center.1, size.1);
    Ok(Rect::new(x, y, width, height))
}

/// The start and the length of a region on one axis.
fn place_axis(output: u32, center: f64, size: u32) -> (u32, u32) {
    let length = size.min(output);
    let start = (center * f64::from(output) - f64::from(length) / 2.0)
        .round()
        .clamp(0.0, f64::from(output - length));
    #[allow(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "the value is an integer in 0..=output after round and clamp"
    )]
    (start as u32, length)
}

/// Returns `region` with at least `margin` more pixels on each side, limited
/// to `output`. `region` must be inside `output`.
///
/// The size of the result depends only on the region size, not on its
/// position: near an output edge the result moves, it does not shrink. Thus
/// a pan to an edge uses the same GPU images.
pub fn grow_region(output: (u32, u32), region: Rect, margin: u32) -> Rect {
    let grow = |output: u32, start: u32, length: u32| {
        let grown = length.saturating_add(2 * margin).min(output);
        (start.saturating_sub(margin).min(output - grown), grown)
    };
    let (x, width) = grow(output.0, region.x, region.width);
    let (y, height) = grow(output.1, region.y, region.height);
    Rect::new(x, y, width, height)
}

/// The GPU objects for regions of one size. A pan at a constant size uses
/// the same objects for each region.
#[derive(Debug)]
pub(super) struct RegionView {
    input: GpuImage,
    targets: DevelopTargets,
    encoder: DisplayEncoder,
}

impl RegionView {
    async fn new(
        ctx: &GpuContext,
        (width, height): (u32, u32),
        space: DisplaySpace,
    ) -> Result<Self, DevelopError> {
        Ok(Self {
            input: GpuImage::new(ctx, width, height, ImageFormat::Rgba32Float).await?,
            targets: DevelopTargets::new(),
            encoder: DisplayEncoder::new(ctx, width, height, space).await?,
        })
    }

    fn size(&self) -> (u32, u32) {
        (self.input.width(), self.input.height())
    }

    /// Uploads `input` (the geometry result of `region` for a source of
    /// `source_size`), runs the later stages of `pipeline` and the display
    /// encode, and reads the RGBA8 pixels into `dst`.
    async fn render(
        &mut self,
        ctx: &GpuContext,
        pipeline: &Pipeline,
        input: &WorkingImage,
        source_size: (u32, u32),
        region: Rect,
        dst: &mut [u8],
    ) -> Result<(), DevelopError> {
        self.input.write_rgba_f32(ctx, input.as_slice()).await?;
        // 1.0: the input has the full resolution.
        let developed = pipeline
            .develop_gpu_region(
                ctx,
                &self.input,
                source_size,
                region,
                1.0,
                &mut self.targets,
            )
            .await?;
        self.encoder.encode(ctx, developed).await?;
        self.encoder.read_into(ctx, dst).await
    }
}

/// Renders the region of `request` from the full-size source `image`.
///
/// `view` keeps the GPU objects between calls. The function makes a new view
/// when the size is different, and frees the old view first.
pub(super) fn render_region(
    ctx: &GpuContext,
    view: &mut Option<RegionView>,
    image: &WorkingImage,
    pipeline: &Pipeline,
    space: DisplaySpace,
    request: &RegionRequest,
) -> Result<RegionFrame, PreviewError> {
    let output = pipeline.output_size(image.width(), image.height())?;
    let region = place_region(output, request.center, request.size)?;
    let margin = if pipeline.sharpener(1.0)?.is_some() {
        SHARPEN_MARGIN
    } else {
        0
    };
    let grown = grow_region(output, region, margin);
    let input = pipeline.develop_region_input(image, grown)?;
    let source_size = (image.width(), image.height());

    let size = (grown.width, grown.height);
    if view.as_ref().is_some_and(|view| view.size() != size) {
        // Free the GPU memory before the new images are made.
        *view = None;
    }
    let mut pixels = vec![0_u8; grown.width as usize * grown.height as usize * 4];
    pollster::block_on(async {
        let mut current = match view.take() {
            Some(current) => current,
            None => RegionView::new(ctx, size, space).await?,
        };
        let result = current
            .render(ctx, pipeline, &input, source_size, grown, &mut pixels)
            .await;
        // Keep the view only after a success.
        if result.is_ok() {
            *view = Some(current);
        }
        result
    })?;
    Ok(RegionFrame {
        region,
        output,
        body: region_body(output, region, grown, &pixels),
    })
}

/// Makes the body: the header, and the part `region` of `pixels`. `pixels`
/// has the RGBA8 pixels of `grown`, which contains `region`.
fn region_body(output: (u32, u32), region: Rect, grown: Rect, pixels: &[u8]) -> Vec<u8> {
    let row_bytes = region.width as usize * 4;
    let mut body = Vec::with_capacity(REGION_HEADER_BYTES + row_bytes * region.height as usize);
    for value in [
        region.x,
        region.y,
        region.width,
        region.height,
        output.0,
        output.1,
    ] {
        body.extend_from_slice(&value.to_le_bytes());
    }
    let left = (region.x - grown.x) as usize * 4;
    for row in pixels
        .chunks_exact(grown.width as usize * 4)
        .skip((region.y - grown.y) as usize)
        .take(region.height as usize)
    {
        body.extend_from_slice(&row[left..left + row_bytes]);
    }
    body
}

#[cfg(test)]
mod tests {
    // Test code: a failed setup is a test failure.
    #![allow(clippy::unwrap_used)]

    use std::time::Instant;

    use expose_core::buffer::ChannelLayout;
    use expose_core::develop::{
        LinearGradient, Mask, MaskAdjustments, MaskShape, NormalizedRect, RadialGradient,
    };
    use expose_develop::SourceInfo;
    use expose_gpu::GpuContextOptions;

    use super::super::engine::{OpenRequest, OriginalTicket, PreviewEngine, test_pattern};
    use super::*;
    use crate::error::{CommandError, ErrorKind};

    /// Opens a session. Returns `None` when the machine has no GPU.
    fn open(engine: &PreviewEngine, image: WorkingImage, keep: bool) -> Option<SessionId> {
        open_with(engine, image, keep.then(|| engine.original_ticket()))
    }

    fn open_with(
        engine: &PreviewEngine,
        image: WorkingImage,
        ticket: Option<OriginalTicket>,
    ) -> Option<SessionId> {
        let request = OpenRequest {
            image,
            source: SourceInfo::RENDERED,
            max_long_edge: 256,
            space: DisplaySpace::Srgb,
            keep_original: ticket,
        };
        match pollster::block_on(engine.open_async(request)) {
            Ok(info) => Some(info.session),
            Err(PreviewError::GpuUnavailable(error)) => {
                eprintln!("SKIPPED: no GPU ({error})");
                None
            }
            Err(error) => panic!("open failed: {error}"),
        }
    }

    fn render(
        engine: &PreviewEngine,
        session: SessionId,
        settings: &DevelopSettings,
        center: (f64, f64),
        size: (u32, u32),
    ) -> Result<RegionFrame, PreviewError> {
        pollster::block_on(engine.render_region_async(RegionRequest {
            session,
            settings: settings.clone(),
            center,
            size,
        }))
    }

    /// The test pattern with fine detail, so that sharpening has an effect.
    fn detailed_image(width: u32, height: u32) -> WorkingImage {
        let mut image = test_pattern(width, height).unwrap();
        for (y, row) in image.rows_mut().enumerate() {
            for (x, pixel) in row.iter_mut().enumerate() {
                if (x / 3 + y / 5) % 2 == 0 {
                    for value in &mut pixel[..3] {
                        *value *= 0.5;
                    }
                }
            }
        }
        image
    }

    fn sharpened() -> DevelopSettings {
        let mut settings = DevelopSettings::default();
        settings.sharpening.amount = 120.0;
        settings.sharpening.radius = 3.0;
        settings.sharpening.masking = 10.0;
        settings
    }

    /// Crop, angle, flip, tone, and sharpening.
    fn all_stages() -> DevelopSettings {
        let mut settings = sharpened();
        settings.tone.exposure = 0.4;
        settings.crop.rect = NormalizedRect {
            left: 0.1,
            top: 0.15,
            width: 0.8,
            height: 0.7,
        };
        settings.crop.angle = 3.0;
        settings.crop.flip_horizontal = true;
        settings
    }

    /// `settings` with a linear and a radial mask.
    fn masked(mut settings: DevelopSettings) -> DevelopSettings {
        let mask = |id, shape, exposure, shadows| Mask {
            id,
            shapes: vec![shape],
            adjustments: MaskAdjustments {
                exposure,
                shadows,
                temperature: 30.0,
                ..MaskAdjustments::default()
            },
            ..Mask::default()
        };
        settings.masks = vec![
            mask(
                1,
                MaskShape::Linear(LinearGradient {
                    start: [0.1, 0.2],
                    end: [0.9, 0.8],
                    invert: false,
                }),
                -1.5,
                0.0,
            ),
            mask(
                2,
                MaskShape::Radial(RadialGradient {
                    center: [0.6, 0.5],
                    radius: [0.3, 0.1],
                    angle: 20.0,
                    ..RadialGradient::default()
                }),
                0.8,
                60.0,
            ),
        ];
        settings
    }

    /// Checks a region frame against the full-size CPU develop.
    fn assert_matches_full_develop(
        image: &WorkingImage,
        settings: &DevelopSettings,
        frame: &RegionFrame,
    ) {
        let full = Pipeline::new(settings, &SourceInfo::RENDERED)
            .unwrap()
            .develop_cpu(image, 1.0)
            .unwrap();
        assert_eq!(frame.output, (full.width(), full.height()));
        let expected = full
            .crop(frame.region)
            .unwrap()
            .to_image::<u8>(DisplaySpace::Srgb.color_space(), ChannelLayout::Rgba)
            .unwrap();
        let pixels = &frame.body[REGION_HEADER_BYTES..];
        assert_eq!(pixels.len(), expected.as_slice().len());
        let worst = pixels
            .iter()
            .zip(expected.as_slice())
            .map(|(a, b)| a.abs_diff(*b))
            .max();
        assert!(worst <= Some(1), "{:?}: {worst:?}", frame.region);
    }

    #[test]
    fn region_matches_the_full_develop() {
        let engine = PreviewEngine::start().unwrap();
        // The long edge is above the base size (4096), so the session keeps
        // a separate original. The second image is its own base.
        for (width, height) in [(4400, 300), (640, 420)] {
            let image = detailed_image(width, height);
            let Some(session) = open(&engine, image.clone(), true) else {
                return;
            };
            for settings in [
                DevelopSettings::default(),
                sharpened(),
                all_stages(),
                masked(DevelopSettings::default()),
                masked(all_stages()),
            ] {
                for center in [(0.5, 0.5), (0.0, 0.0), (1.0, 1.0), (0.97, 0.03)] {
                    let frame = render(&engine, session, &settings, center, (150, 90)).unwrap();
                    assert_eq!((frame.region.width, frame.region.height), (150, 90));
                    assert_matches_full_develop(&image, &settings, &frame);
                }
            }
            // Larger than the output: the full output.
            let settings = all_stages();
            let frame = render(&engine, session, &settings, (0.2, 0.9), (6000, 6000)).unwrap();
            assert_eq!(
                frame.region,
                Rect::from_size(frame.output.0, frame.output.1)
            );
            assert_matches_full_develop(&image, &settings, &frame);
        }
    }

    #[test]
    fn region_errors_have_the_command_kinds() {
        let engine = PreviewEngine::start().unwrap();
        let settings = DevelopSettings::default();
        let kind = |result: Result<RegionFrame, PreviewError>| {
            CommandError::from(result.unwrap_err()).kind
        };
        // No open yet, so this needs no GPU.
        let result = render(&engine, 5, &settings, (0.5, 0.5), (10, 10));
        assert_eq!(kind(result), ErrorKind::NotFound);

        let Some(first) = open(&engine, test_pattern(64, 48).unwrap(), true) else {
            return;
        };
        let result = render(&engine, first, &settings, (0.5, 0.5), (0, 10));
        assert_eq!(kind(result), ErrorKind::InvalidInput);
        let result = render(&engine, first, &settings, (f64::NAN, 0.5), (10, 10));
        assert_eq!(kind(result), ErrorKind::InvalidInput);
        let mut bad = DevelopSettings::default();
        bad.tone.exposure = f32::NAN;
        let result = render(&engine, first, &bad, (0.5, 0.5), (10, 10));
        assert_eq!(kind(result), ErrorKind::InvalidInput);

        // An open without an original keeps the original of the first one.
        let Some(plain) = open(&engine, test_pattern(64, 48).unwrap(), false) else {
            return;
        };
        let result = render(&engine, plain, &settings, (0.5, 0.5), (10, 10));
        assert!(matches!(result, Err(PreviewError::NoOriginal(id)) if id == plain));
        render(&engine, first, &settings, (0.5, 0.5), (10, 10)).unwrap();

        // The region request marked the first session as used, so this open
        // closes the plain session. It also removes the first original.
        let Some(second) = open(&engine, test_pattern(64, 48).unwrap(), true) else {
            return;
        };
        let result = render(&engine, plain, &settings, (0.5, 0.5), (10, 10));
        assert_eq!(kind(result), ErrorKind::NotFound);
        let result = render(&engine, first, &settings, (0.5, 0.5), (10, 10));
        assert!(matches!(result, Err(PreviewError::NoOriginal(id)) if id == first));
        render(&engine, second, &settings, (0.5, 0.5), (10, 10)).unwrap();
    }

    /// The decode of an older photo can end after the decode of a newer one.
    #[test]
    fn late_open_of_an_older_photo_does_not_take_the_original() {
        let engine = PreviewEngine::start().unwrap();
        let settings = DevelopSettings::default();
        let older = engine.original_ticket();
        let newer = engine.original_ticket();
        let image = || test_pattern(64, 48).unwrap();
        let Some(current) = open_with(&engine, image(), Some(newer)) else {
            return;
        };
        let Some(late) = open_with(&engine, image(), Some(older)) else {
            return;
        };
        render(&engine, current, &settings, (0.5, 0.5), (10, 10)).unwrap();
        let result = render(&engine, late, &settings, (0.5, 0.5), (10, 10));
        assert!(matches!(result, Err(PreviewError::NoOriginal(id)) if id == late));
    }

    fn median_ms(mut times: Vec<f64>) -> f64 {
        times.sort_by(f64::total_cmp);
        times[times.len() / 2]
    }

    /// Region timings for a 24 MP source. Run with:
    /// `cargo test -p expose-desktop --release -- --ignored --nocapture region_timings`
    #[test]
    #[ignore = "timing measurement; run by hand"]
    fn region_timings() {
        const RUNS: u32 = 15;
        let Ok(ctx) = pollster::block_on(GpuContext::new(GpuContextOptions::default())) else {
            eprintln!("SKIPPED: no GPU");
            return;
        };
        let image = test_pattern(6000, 4000).unwrap();
        let mut turned = sharpened();
        turned.crop.angle = 3.0;
        turned.crop.rect = expose_develop::max_inscribed_rect(6000, 4000, 3.0, None).unwrap();
        for (name, settings) in [
            ("angle 0", DevelopSettings::default()),
            ("angle 0 + sharpening", sharpened()),
            ("angle 3 + sharpening", turned),
        ] {
            let pipeline = Pipeline::new(&settings, &SourceInfo::RENDERED).unwrap();
            let run = |view: &mut Option<RegionView>, i: u32| {
                let request = RegionRequest {
                    session: 1,
                    settings: settings.clone(),
                    center: (0.3 + 0.02 * f64::from(i), 0.5),
                    size: (2560, 1600),
                };
                let started = Instant::now();
                render_region(&ctx, view, &image, &pipeline, DisplaySpace::Srgb, &request).unwrap();
                started.elapsed().as_secs_f64() * 1000.0
            };
            let mut view = None;
            let first = run(&mut view, 0);
            let reused = median_ms((0..RUNS).map(|i| run(&mut view, i)).collect());
            let fresh = median_ms((0..RUNS).map(|i| run(&mut None, i)).collect());
            let output = pipeline.output_size(6000, 4000).unwrap();
            let input = Rect::new(500, 500, 2592, 1632);
            assert!(Rect::from_size(output.0, output.1).contains_rect(&input));
            let cpu = median_ms(
                (0..RUNS)
                    .map(|_| {
                        let started = Instant::now();
                        drop(pipeline.develop_region_input(&image, input).unwrap());
                        started.elapsed().as_secs_f64() * 1000.0
                    })
                    .collect(),
            );
            eprintln!(
                "{name}: first {first:.1} ms, kept view {reused:.1} ms, new view {fresh:.1} ms, \
                 CPU geometry part {cpu:.1} ms"
            );
        }
    }

    #[test]
    fn region_is_inside_the_output() {
        let output = (1000, 600);
        let place = |x, y, w, h| place_region(output, (x, y), (w, h)).unwrap();
        assert_eq!(place(0.5, 0.5, 200, 100), Rect::new(400, 250, 200, 100));
        // The corners.
        assert_eq!(place(0.0, 0.0, 200, 100), Rect::new(0, 0, 200, 100));
        assert_eq!(place(1.0, 0.0, 200, 100), Rect::new(800, 0, 200, 100));
        assert_eq!(place(0.0, 1.0, 200, 100), Rect::new(0, 500, 200, 100));
        assert_eq!(place(1.0, 1.0, 200, 100), Rect::new(800, 500, 200, 100));
        // Larger than the output on one axis, and on both.
        assert_eq!(place(0.9, 0.1, 4000, 100), Rect::new(0, 10, 1000, 100));
        assert_eq!(
            place(0.9, 0.1, MAX_REGION_SIDE, MAX_REGION_SIDE),
            Rect::new(0, 0, 1000, 600)
        );
    }

    #[test]
    fn bad_centers_and_sizes_are_errors() {
        for (center, size) in [
            ((f64::NAN, 0.5), (10, 10)),
            ((0.5, f64::INFINITY), (10, 10)),
            ((-0.01, 0.5), (10, 10)),
            ((0.5, 1.01), (10, 10)),
            ((0.5, 0.5), (0, 10)),
            ((0.5, 0.5), (10, 0)),
            ((0.5, 0.5), (MAX_REGION_SIDE + 1, 10)),
        ] {
            assert!(
                matches!(
                    place_region((100, 100), center, size),
                    Err(PreviewError::InvalidRegion(_))
                ),
                "{center:?} {size:?}"
            );
        }
    }

    #[test]
    fn grown_region_keeps_its_size_at_the_edges() {
        let output = (1000, 600);
        let grow = |x, y| grow_region(output, Rect::new(x, y, 200, 100), 16);
        assert_eq!(grow(400, 250), Rect::new(384, 234, 232, 132));
        assert_eq!(grow(0, 0), Rect::new(0, 0, 232, 132));
        assert_eq!(grow(800, 500), Rect::new(768, 468, 232, 132));
        // One pixel from the edge: the output edge is still in the region.
        assert_eq!(grow(1, 499), Rect::new(0, 468, 232, 132));
        // The output limits the size.
        assert_eq!(
            grow_region(output, Rect::new(5, 0, 990, 600), 16),
            Rect::new(0, 0, 1000, 600)
        );
        // No margin: no change.
        let region = Rect::new(3, 4, 5, 6);
        assert_eq!(grow_region(output, region, 0), region);
    }

    #[test]
    fn body_has_the_header_and_the_cut_pixels() {
        // A grown region of 4 x 3 pixels; each pixel has its index.
        let pixels: Vec<u8> = (0..12_u8).flat_map(|i| [i, i, i, 255]).collect();
        let grown = Rect::new(9, 19, 4, 3);
        let region = Rect::new(10, 20, 2, 1);
        let body = region_body((300, 0x0102), region, grown, &pixels);
        assert_eq!(body.len(), REGION_HEADER_BYTES + 8);
        let expected_header = [
            [10, 0, 0, 0],
            [20, 0, 0, 0],
            [2, 0, 0, 0],
            [1, 0, 0, 0],
            [44, 1, 0, 0],
            [2, 1, 0, 0],
        ]
        .concat();
        assert_eq!(&body[..REGION_HEADER_BYTES], expected_header);
        // Row 1, columns 1 and 2.
        assert_eq!(&body[REGION_HEADER_BYTES..], &[5, 5, 5, 255, 6, 6, 6, 255]);
    }
}
