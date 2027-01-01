//! Calculations on the base image of a preview session: the as-shot white
//! balance, the white balance from a sampled point, and the automatic tone.
//!
//! All functions are pure and use the CPU only, so their tests need no GPU.

use std::ops::RangeInclusive;

use expose_core::buffer::WorkingImage;
use expose_core::develop::{BasicTone, DevelopSettings, ranges};
use expose_develop::{
    LuminanceHistogram, Pipeline, SourceInfo, SourceWhite, auto_tone,
    chromaticity_to_temperature_tint, downsample_area,
};
use serde::Serialize;

use super::engine::PreviewError;

/// The half side of the sample window: the window has
/// `2 * SAMPLE_RADIUS + 1` base pixels on each side (5 x 5).
const SAMPLE_RADIUS: i64 = 2;

/// A mean channel value at or above this value is clipped. The ratio of the
/// channels is then not the color of the surface.
const CLIPPED_LEVEL: f64 = 0.99;

/// A sample with all mean channel values below this value is too dark: noise
/// controls the ratio of the channels.
const DARK_LEVEL: f64 = 0.001;

/// The largest long edge of the image that the automatic tone develops.
const AUTO_TONE_LONG_EDGE: u32 = 1024;

/// White balance values, as the sliders show them.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemperatureTint {
    /// Temperature in kelvin, a whole number in the slider range.
    pub temperature: f32,
    /// Tint, a whole number in the slider range.
    pub tint: f32,
}

/// The result of a white balance sample.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WhiteBalanceSample {
    /// Temperature in kelvin, a whole number in the slider range.
    pub temperature: f32,
    /// Tint, a whole number in the slider range.
    pub tint: f32,
    /// `true` when the sample needs a value outside a slider range, so the
    /// result does not make the sampled point fully neutral.
    pub clamped: bool,
}

/// Clamps `value` to the slider `range` and rounds it to a whole number.
/// The second result is `true` when the clamp changed the value.
fn slider_value(value: f64, range: &RangeInclusive<f32>) -> (f32, bool) {
    let limited = value.clamp(f64::from(*range.start()), f64::from(*range.end()));
    #[allow(
        clippy::cast_possible_truncation,
        reason = "the value is in a slider range, which is small"
    )]
    let rounded = limited.round() as f32;
    #[allow(clippy::float_cmp, reason = "an unchanged value has the same bits")]
    let clamped = limited != value;
    (rounded, clamped)
}

fn sliders(kelvin: f64, tint: f64) -> WhiteBalanceSample {
    let (temperature, temperature_clamped) = slider_value(kelvin, &ranges::TEMPERATURE);
    let (tint, tint_clamped) = slider_value(tint, &ranges::TINT);
    WhiteBalanceSample {
        temperature,
        tint,
        clamped: temperature_clamped || tint_clamped,
    }
}

/// Returns the as-shot white balance of `source` as slider values.
pub(super) fn as_shot(source: &SourceInfo) -> Result<TemperatureTint, PreviewError> {
    let (kelvin, tint) = source
        .as_shot_temperature_tint()
        .map_err(expose_develop::DevelopError::from)?;
    let values = sliders(kelvin, tint);
    Ok(TemperatureTint {
        temperature: values.temperature,
        tint: values.tint,
    })
}

/// Returns the white balance that makes the point `(x, y)` neutral.
///
/// `x` and `y` are in `0..=1`, relative to the frame that `settings` gives
/// (after flip, straighten, and crop). The sample comes from `base` before
/// all develop stages.
pub(super) fn sample_white_balance(
    base: &WorkingImage,
    source: &SourceInfo,
    settings: &DevelopSettings,
    x: f64,
    y: f64,
) -> Result<WhiteBalanceSample, PreviewError> {
    let in_frame = |v: f64| v.is_finite() && (0.0..=1.0).contains(&v);
    if !in_frame(x) || !in_frame(y) {
        return Err(PreviewError::WhiteBalanceSample(
            "the sample point is outside the image",
        ));
    }
    let geometry = Pipeline::new(settings, source)?.geometry(base.width(), base.height())?;
    let (out_width, out_height) = geometry.output_size();
    let (source_x, source_y) =
        geometry.source_position(output_pixel(x, out_width), output_pixel(y, out_height));
    let mean = window_mean(base, source_x, source_y)?;
    if mean.iter().any(|&v| v >= CLIPPED_LEVEL) {
        return Err(PreviewError::WhiteBalanceSample(
            "the sampled area is clipped",
        ));
    }
    if mean.iter().all(|&v| v < DARK_LEVEL) {
        return Err(PreviewError::WhiteBalanceSample(
            "the sampled area is too dark",
        ));
    }
    let not_a_light =
        |_| PreviewError::WhiteBalanceSample("the sampled color cannot be a neutral surface");
    let chromaticity = SourceWhite::NeutralRgb(mean)
        .chromaticity()
        .map_err(not_a_light)?;
    let (kelvin, tint) = chromaticity_to_temperature_tint(chromaticity).map_err(not_a_light)?;
    Ok(sliders(kelvin, tint))
}

/// The index of the output pixel at the relative position `v` (in `0..=1`).
fn output_pixel(v: f64, size: u32) -> u32 {
    #[allow(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "the product is in 0..=size"
    )]
    let index = (v * f64::from(size)).floor() as u32;
    index.min(size.saturating_sub(1))
}

/// The mean RGB value of the sample window around the continuous position
/// `(x, y)`. Pixels outside the image and fully transparent pixels are not
/// counted.
fn window_mean(image: &WorkingImage, x: f32, y: f32) -> Result<[f64; 3], PreviewError> {
    #[allow(
        clippy::cast_possible_truncation,
        reason = "a position is near the image, far below the i64 limit"
    )]
    let (cx, cy) = (x.floor() as i64, y.floor() as i64);
    let mut sum = [0.0_f64; 3];
    let mut count = 0_u32;
    for py in cy - SAMPLE_RADIUS..=cy + SAMPLE_RADIUS {
        for px in cx - SAMPLE_RADIUS..=cx + SAMPLE_RADIUS {
            // A negative coordinate is outside the image.
            let (Ok(px), Ok(py)) = (u32::try_from(px), u32::try_from(py)) else {
                continue;
            };
            let Some(pixel) = image.pixel(px, py) else {
                continue;
            };
            if pixel[3] <= 0.0 {
                continue;
            }
            for (s, v) in sum.iter_mut().zip(pixel) {
                *s += f64::from(v);
            }
            count += 1;
        }
    }
    if count == 0 {
        return Err(PreviewError::WhiteBalanceSample(
            "the sampled area is transparent",
        ));
    }
    Ok(sum.map(|s| s / f64::from(count)))
}

/// Returns the automatic tone values for `base`.
///
/// Only the white balance and the crop of `settings` have an effect, so the
/// result does not depend on the current tone values.
pub(super) fn automatic_tone(
    base: &WorkingImage,
    source: &SourceInfo,
    settings: &DevelopSettings,
) -> Result<BasicTone, PreviewError> {
    let neutral = DevelopSettings {
        white_balance: settings.white_balance.clone(),
        crop: settings.crop.clone(),
        ..DevelopSettings::default()
    };
    let pipeline = Pipeline::new(&neutral, source)?;
    let small = downsample_area(base, AUTO_TONE_LONG_EDGE)?;
    // The pixel scale only sets the sharpening radius, and these settings
    // have no sharpening.
    let developed = pipeline.develop_cpu_owned(small, 1.0)?;
    Ok(auto_tone(&LuminanceHistogram::from_image(&developed))?)
}

#[cfg(test)]
mod tests {
    // Test code: a failed setup is a test failure.
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use expose_core::develop::{
        Mask, MaskAdjustments, MaskShape, NormalizedRect, RadialGradient, WhiteBalanceMode,
    };

    use super::*;

    const SOURCE: SourceInfo = SourceInfo::RENDERED;
    const TINTED: [f32; 4] = [0.35, 0.30, 0.22, 1.0];

    fn image(width: u32, height: u32, color: impl Fn(u32, u32) -> [f32; 4]) -> WorkingImage {
        let color = &color;
        let pixels = (0..height)
            .flat_map(|y| (0..width).map(move |x| color(x, y)))
            .collect();
        WorkingImage::from_pixels(width, height, pixels).unwrap()
    }

    fn uniform(color: [f32; 4]) -> WorkingImage {
        image(64, 48, |_, _| color)
    }

    fn sample(
        base: &WorkingImage,
        settings: &DevelopSettings,
        x: f64,
        y: f64,
    ) -> Result<WhiteBalanceSample, PreviewError> {
        sample_white_balance(base, &SOURCE, settings, x, y)
    }

    fn sample_center(color: [f32; 4]) -> Result<WhiteBalanceSample, PreviewError> {
        sample(&uniform(color), &DevelopSettings::default(), 0.5, 0.5)
    }

    fn message(result: Result<WhiteBalanceSample, PreviewError>) -> String {
        match result {
            Err(error @ PreviewError::WhiteBalanceSample(_)) => error.to_string(),
            other => panic!("expected a sample error, got {other:?}"),
        }
    }

    #[test]
    fn sampled_white_balance_makes_the_point_neutral() {
        let base = uniform(TINTED);
        let values = sample_center(TINTED).unwrap();
        assert!(!values.clamped);
        assert!(values.temperature.fract() == 0.0 && values.tint.fract() == 0.0);
        let mut settings = DevelopSettings::default();
        settings.white_balance.mode = WhiteBalanceMode::Custom;
        settings.white_balance.temperature = values.temperature;
        settings.white_balance.tint = values.tint;
        let out = Pipeline::new(&settings, &SOURCE)
            .unwrap()
            .develop_cpu(&base, 1.0)
            .unwrap();
        let [r, g, b, _] = out.pixel(10, 10).unwrap();
        let spread = r.max(g).max(b) - r.min(g).min(b);
        assert!(spread / ((r + g + b) / 3.0) < 0.01, "{r} {g} {b}");
    }

    #[test]
    fn sample_position_follows_crop_and_flip() {
        const LEFT: [f32; 4] = [0.35, 0.30, 0.22, 1.0];
        const MIDDLE: [f32; 4] = [0.25, 0.30, 0.34, 1.0];
        const RIGHT: [f32; 4] = [0.30, 0.30, 0.30, 1.0];
        // Three bands: 0..50, 50..150, and 150..200.
        let base = image(200, 100, |x, _| match x {
            0..50 => LEFT,
            50..150 => MIDDLE,
            _ => RIGHT,
        });
        let expected = |color| sample_center(color).unwrap();
        let plain = DevelopSettings::default();
        assert_eq!(sample(&base, &plain, 0.1, 0.5).unwrap(), expected(LEFT));
        assert_eq!(sample(&base, &plain, 0.9, 0.5).unwrap(), expected(RIGHT));

        // The crop keeps 100..200: its left part is the middle band.
        let mut crop = DevelopSettings::default();
        crop.crop.rect = NormalizedRect {
            left: 0.5,
            top: 0.0,
            width: 0.5,
            height: 1.0,
        };
        assert_eq!(sample(&base, &crop, 0.1, 0.5).unwrap(), expected(MIDDLE));
        assert_eq!(sample(&base, &crop, 0.9, 0.5).unwrap(), expected(RIGHT));

        let mut flip = DevelopSettings::default();
        flip.crop.flip_horizontal = true;
        assert_eq!(sample(&base, &flip, 0.1, 0.5).unwrap(), expected(RIGHT));
        assert_eq!(sample(&base, &flip, 0.9, 0.5).unwrap(), expected(LEFT));
    }

    #[test]
    fn corner_samples_use_the_pixels_inside_the_image() {
        let base = uniform(TINTED);
        let plain = DevelopSettings::default();
        let center = sample_center(TINTED).unwrap();
        assert_eq!(sample(&base, &plain, 1.0, 1.0).unwrap(), center);
        assert_eq!(sample(&base, &plain, 0.0, 0.0).unwrap(), center);
    }

    #[test]
    fn transparent_pixels_are_not_counted() {
        // Transparent pixels have another color and must have no effect.
        let base = image(64, 48, |x, _| {
            if x % 2 == 0 {
                TINTED
            } else {
                [0.0, 1.0, 0.0, 0.0]
            }
        });
        let values = sample(&base, &DevelopSettings::default(), 0.5, 0.5).unwrap();
        assert_eq!(values, sample_center(TINTED).unwrap());
    }

    #[test]
    fn unusable_samples_fail() {
        assert!(message(sample_center([1.0, 0.5, 0.5, 1.0])).contains("clipped"));
        assert!(message(sample_center([0.0005, 0.0005, 0.0005, 1.0])).contains("dark"));
        assert!(message(sample_center([0.5, 0.5, 0.5, 0.0])).contains("transparent"));
        let base = uniform(TINTED);
        for (x, y) in [
            (-0.01, 0.5),
            (0.5, 1.01),
            (f64::NAN, 0.5),
            (0.5, f64::INFINITY),
        ] {
            let result = sample(&base, &DevelopSettings::default(), x, y);
            assert!(message(result).contains("outside"), "{x} {y}");
        }
    }

    #[test]
    fn strong_color_is_clamped_to_the_slider_ranges() {
        let values = sample_center([0.6, 0.2, 0.05, 1.0]).unwrap();
        assert!(values.clamped);
        assert!(ranges::TEMPERATURE.contains(&values.temperature));
        assert!(ranges::TINT.contains(&values.tint));
    }

    #[test]
    fn as_shot_of_a_rendered_source_is_near_d65() {
        let values = as_shot(&SOURCE).unwrap();
        assert!(
            (6400.0..=6600.0).contains(&values.temperature),
            "{values:?}"
        );
        assert!((-15.0..=-5.0).contains(&values.tint), "{values:?}");
    }

    #[test]
    fn new_types_serialize_with_camel_case_names() {
        let sample = WhiteBalanceSample {
            temperature: 5000.0,
            tint: 3.0,
            clamped: true,
        };
        assert_eq!(
            serde_json::to_value(sample).unwrap(),
            serde_json::json!({ "temperature": 5000.0, "tint": 3.0, "clamped": true })
        );
        let info = crate::preview::SessionInfo {
            session: 1,
            width: 2,
            height: 3,
            as_shot: TemperatureTint {
                temperature: 6500.0,
                tint: -10.0,
            },
        };
        assert_eq!(
            serde_json::to_value(info).unwrap(),
            serde_json::json!({
                "session": 1, "width": 2, "height": 3,
                "asShot": { "temperature": 6500.0, "tint": -10.0 },
            })
        );
    }

    /// A gradient from black to `max`.
    fn ramp(width: u32, max: f32) -> WorkingImage {
        image(width, 32, |x, _| {
            #[allow(clippy::cast_precision_loss, reason = "small test sizes")]
            let v = max * (x + 1) as f32 / width as f32;
            [v, v, v, 1.0]
        })
    }

    #[test]
    fn automatic_tone_brightens_a_dark_image_and_ignores_the_tone_settings() {
        let base = ramp(128, 0.05);
        let plain = automatic_tone(&base, &SOURCE, &DevelopSettings::default()).unwrap();
        assert!(plain.exposure > 0.0, "{plain:?}");
        let mut edited = DevelopSettings::default();
        edited.tone.exposure = 2.0;
        edited.tone.contrast = 40.0;
        edited.tone.blacks = -30.0;
        assert_eq!(automatic_tone(&base, &SOURCE, &edited).unwrap(), plain);
    }

    #[test]
    fn local_masks_do_not_change_the_analysis() {
        let mask = Mask {
            id: 1,
            shapes: vec![MaskShape::Radial(RadialGradient::default())],
            adjustments: MaskAdjustments {
                exposure: 3.0,
                temperature: 80.0,
                ..MaskAdjustments::default()
            },
            ..Mask::default()
        };
        let masked = DevelopSettings {
            masks: vec![mask],
            ..DevelopSettings::default()
        };
        let plain = DevelopSettings::default();
        let base = ramp(128, 0.05);
        assert_eq!(
            automatic_tone(&base, &SOURCE, &masked).unwrap(),
            automatic_tone(&base, &SOURCE, &plain).unwrap()
        );
        let base = uniform(TINTED);
        assert_eq!(
            sample(&base, &masked, 0.5, 0.5).unwrap(),
            sample(&base, &plain, 0.5, 0.5).unwrap()
        );
    }

    #[test]
    fn automatic_tone_ignores_pixels_outside_the_crop() {
        let dark = ramp(128, 0.05);
        let both = image(256, 32, |x, y| dark.pixel(x, y).unwrap_or([4.0; 4]));
        let mut crop = DevelopSettings::default();
        crop.crop.rect = NormalizedRect {
            left: 0.0,
            top: 0.0,
            width: 0.5,
            height: 1.0,
        };
        let expected = automatic_tone(&dark, &SOURCE, &DevelopSettings::default()).unwrap();
        assert_eq!(automatic_tone(&both, &SOURCE, &crop).unwrap(), expected);
        assert_ne!(
            automatic_tone(&both, &SOURCE, &DevelopSettings::default()).unwrap(),
            expected
        );
    }

    #[test]
    #[ignore = "timing; run with --release -- --ignored --nocapture"]
    fn automatic_tone_timing() {
        let base = crate::preview::test_pattern(4096, 2731).unwrap();
        let started = std::time::Instant::now();
        automatic_tone(&base, &SOURCE, &DevelopSettings::default()).unwrap();
        eprintln!("auto tone, 4096 px base: {:?}", started.elapsed());
    }
}
