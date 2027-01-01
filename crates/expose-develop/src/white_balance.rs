//! White balance: chromatic adaptation from the scene white to D65.
//!
//! # Algorithm
//!
//! 1. Find the scene white chromaticity from the settings:
//!    - as shot: [`SourceInfo::as_shot`] (D65 for a rendered source),
//!    - preset: the preset temperature and tint,
//!    - custom: the temperature and tint sliders.
//!
//!    Temperature and tint go through
//!    [`temperature_tint_to_chromaticity`] (Planckian locus plus a
//!    perpendicular `Duv` offset).
//! 2. Make the Bradford adaptation matrix from the scene white to D65 in
//!    CIE XYZ, and express it in the working space:
//!    `M = XYZ_to_working * Bradford(scene -> D65) * working_to_XYZ`.
//!
//! The matrix maps a neutral surface under the scene light to neutral gray,
//! and keeps its luminance. Temperature and tint describe the *light*:
//! a higher temperature tells the pipeline that the light was bluer, so the
//! result becomes warmer. A higher tint tells it that the light was greener,
//! so the result becomes more magenta.
//!
//! For a rendered source (white already at D65), a custom temperature of
//! about 6500 K with a tint of about +10 is near the identity (see
//! [`SourceInfo::as_shot_temperature_tint`]).
//!
//! RAW decoders can also apply white balance as camera RGB gains before the
//! camera matrix. This pipeline uses one adaptation in the working space for
//! all sources, so that the same code handles rendered and RAW sources.

use expose_core::CoreResult;
use expose_core::color::{
    Chromaticity, ColorSpaceId, Mat3, WORKING_WHITE, bradford_adaptation,
    temperature_tint_to_chromaticity,
};
use expose_core::develop::{WhiteBalance, WhiteBalanceMode};

use crate::error::{DevelopError, DevelopResult};
use crate::source::{SourceInfo, SourceWhite, chromaticity_to_temperature_tint};

/// Returns the scene white for the settings, or `None` when the white
/// balance is the identity (as shot on a rendered source).
pub(crate) fn scene_white(
    settings: &WhiteBalance,
    source: &SourceInfo,
) -> DevelopResult<Option<Chromaticity>> {
    let from_temperature = |kelvin: f32, tint: f32| {
        temperature_tint_to_chromaticity(f64::from(kelvin), f64::from(tint))
            .map(Some)
            .map_err(DevelopError::Settings)
    };
    match settings.mode {
        WhiteBalanceMode::AsShot => match source.as_shot {
            SourceWhite::Rendered => Ok(None),
            other => other.chromaticity().map(Some).map_err(DevelopError::Source),
        },
        WhiteBalanceMode::Preset(preset) => {
            let (kelvin, tint) = preset.temperature_tint();
            from_temperature(kelvin, tint)
        }
        WhiteBalanceMode::Custom => from_temperature(settings.temperature, settings.tint),
    }
}

/// Returns the working-space matrix that adapts `scene_white` to D65.
///
/// See the module documentation for the formula. For `scene_white` = D65
/// the result is the identity within `1e-12`.
pub fn white_balance_matrix(scene_white: Chromaticity) -> CoreResult<Mat3> {
    let to_xyz = ColorSpaceId::LinearRec2020.definition().to_xyz()?;
    let adapt = bradford_adaptation(scene_white, WORKING_WHITE)?;
    Ok(to_xyz.inverse()? * adapt * to_xyz)
}

/// Mired change for one step of the relative temperature slider. 100 steps
/// move the white from D65 (about 154 mired, 6500 K) to about 254 mired
/// (3900 K), and -100 steps to about 54 mired (18600 K). Both are inside the
/// range of the Planckian locus helper.
const MIRED_PER_STEP: f64 = 1.0;

/// Returns the working-space matrix of a relative white balance change (the
/// temperature and tint of a local mask, each in `-100..=100`).
///
/// The input is already balanced, so its neutral color is D65. The matrix is
/// the Bradford adaptation from D65 to a shifted white:
///
/// - Temperature: the shifted white has the color temperature of D65 plus
///   [`MIRED_PER_STEP`] mired for each step. Equal mired steps look about
///   equal, and equal kelvin steps do not. A positive value is warmer.
/// - Tint: the same unit as the global tint (a distance from the Planckian
///   locus). A positive value is more magenta.
///
/// D65 gray gets the color of the shifted white and keeps its luminance.
/// `(0, 0)` gives the identity within the precision of the temperature
/// search; the caller must skip it.
pub(crate) fn relative_white_balance_matrix(temperature: f64, tint: f64) -> CoreResult<Mat3> {
    let (kelvin, base_tint) = chromaticity_to_temperature_tint(WORKING_WHITE)?;
    let mired = 1e6 / kelvin + MIRED_PER_STEP * temperature;
    // The target is the color that gray gets, not the color of a light to
    // correct. Thus a magenta result needs a lower tint.
    let target = temperature_tint_to_chromaticity(1e6 / mired, base_tint - tint)?;
    let to_xyz = ColorSpaceId::LinearRec2020.definition().to_xyz()?;
    let adapt = bradford_adaptation(WORKING_WHITE, target)?;
    Ok(to_xyz.inverse()? * adapt * to_xyz)
}

#[cfg(test)]
mod tests {
    use super::*;
    use expose_core::color::{luminance, mul_vec_f32, white};

    #[test]
    fn relative_change_is_warmer_and_more_magenta_for_positive_values() {
        let apply = |temperature, tint| {
            let m = relative_white_balance_matrix(temperature, tint).unwrap();
            mul_vec_f32(&m.to_f32(), [0.5; 3])
        };
        let mut last = apply(-100.0, 0.0);
        for step in [-50.0, 0.0, 50.0, 100.0] {
            let out = apply(step, 0.0);
            assert!(out[0] / out[2] > last[0] / last[2] * 1.05, "{step}");
            last = out;
        }
        let magenta = apply(0.0, 50.0);
        assert!(magenta[1] < magenta[0] && magenta[1] < magenta[2]);
        let green = apply(0.0, -50.0);
        assert!(green[1] > green[0] && green[1] > green[2]);
        // Gray keeps its luminance, and there is no jump near 0.
        for (temperature, tint) in [(100.0, 100.0), (-100.0, -100.0), (100.0, -100.0)] {
            assert!((luminance(apply(temperature, tint)) - 0.5).abs() < 1e-5);
        }
        for v in apply(1e-3, 0.0) {
            assert!((v - 0.5).abs() < 1e-4);
        }
    }
    use expose_core::develop::WhiteBalancePreset;

    #[test]
    fn d65_gives_identity() {
        let m = white_balance_matrix(white::D65).unwrap();
        for r in 0..3 {
            for c in 0..3 {
                let expected = if r == c { 1.0 } else { 0.0 };
                assert!((m.rows[r][c] - expected).abs() < 1e-12);
            }
        }
    }

    #[test]
    fn scene_neutral_becomes_gray_with_same_luminance() {
        let warm = temperature_tint_to_chromaticity(3000.0, 0.0).unwrap();
        let m = white_balance_matrix(warm).unwrap();
        // The working RGB of a neutral surface under the warm light.
        let to_xyz = ColorSpaceId::LinearRec2020.definition().to_xyz().unwrap();
        let neutral = to_xyz.inverse().unwrap().mul_vec(warm.to_xyz().unwrap());
        #[allow(clippy::cast_possible_truncation)]
        let neutral_f32 = neutral.map(|v| (v * 0.4) as f32);
        let out = mul_vec_f32(&m.to_f32(), neutral_f32);
        for v in out {
            assert!((v - 0.4).abs() < 1e-5, "{out:?}");
        }
        assert!((luminance(neutral_f32) - luminance(out)).abs() < 1e-5);
    }

    #[test]
    fn higher_temperature_makes_result_warmer() {
        let gray = [0.5_f32; 3];
        let apply = |kelvin| {
            let c = temperature_tint_to_chromaticity(kelvin, 0.0).unwrap();
            mul_vec_f32(&white_balance_matrix(c).unwrap().to_f32(), gray)
        };
        let cool = apply(4000.0);
        let warm = apply(9000.0);
        assert!(warm[0] / warm[2] > cool[0] / cool[2]);
    }

    #[test]
    fn positive_tint_makes_the_result_more_magenta() {
        let apply = |tint| {
            let wb = WhiteBalance {
                mode: WhiteBalanceMode::Custom,
                temperature: 6500.0,
                tint,
            };
            let c = scene_white(&wb, &SourceInfo::RENDERED).unwrap().unwrap();
            mul_vec_f32(&white_balance_matrix(c).unwrap().to_f32(), [0.5; 3])
        };
        let magenta = apply(80.0);
        assert!(magenta[1] < magenta[0] && magenta[1] < magenta[2]);
        let green = apply(-80.0);
        assert!(green[1] > green[0] && green[1] > green[2]);
    }

    #[test]
    fn scene_white_modes() {
        let mut wb = WhiteBalance::default();
        assert_eq!(scene_white(&wb, &SourceInfo::RENDERED).unwrap(), None);
        let raw = SourceInfo {
            as_shot: SourceWhite::Chromaticity(white::D50),
        };
        assert_eq!(scene_white(&wb, &raw).unwrap(), Some(white::D50));
        wb.mode = WhiteBalanceMode::Preset(WhiteBalancePreset::Tungsten);
        let c = scene_white(&wb, &raw).unwrap().unwrap();
        assert_eq!(c, temperature_tint_to_chromaticity(2850.0, 0.0).unwrap());
        wb.mode = WhiteBalanceMode::Custom;
        wb.temperature = 7000.0;
        wb.tint = 20.0;
        let c = scene_white(&wb, &SourceInfo::RENDERED).unwrap().unwrap();
        assert_eq!(c, temperature_tint_to_chromaticity(7000.0, 20.0).unwrap());
        let bad = SourceInfo {
            as_shot: SourceWhite::NeutralRgb([0.0; 3]),
        };
        wb.mode = WhiteBalanceMode::AsShot;
        assert!(matches!(
            scene_white(&wb, &bad),
            Err(DevelopError::Source(_))
        ));
    }
}
