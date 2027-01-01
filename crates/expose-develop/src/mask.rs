//! Local masks: adjustments in a part of the photo.
//!
//! This module is the CPU reference. The GPU kernel (`shaders/mask.wgsl`,
//! parameters in `mask_gpu.rs`) does the same arithmetic in the same order.
//!
//! # Render
//!
//! The masks run after all global tone stages and before sharpening, in list
//! order. Each mask mixes its input with the adjusted input:
//!
//! `out = in * (1 - w) + adjusted(in) * w`
//!
//! `w` is the weight of the mask at the pixel. At `w = 0` the pixel keeps its
//! bits. `adjusted` is the white balance and exposure matrix, and then the
//! tone LUT (zones and contrast; see [`crate::tone`]). Alpha does not change.
//!
//! # Position
//!
//! The weight depends on the **source** position of the output pixel (see
//! [`Geometry::source_position`]), so a mask stays on its subject under
//! crop, straighten, and flip. The unit of all positions is the source long
//! edge: `q = s / L`. In this unit, the axes have the same scale (an ellipse
//! keeps its shape), and the values do not depend on the image resolution.
//! Thus a preview and the full-size result agree.
//!
//! # Weights
//!
//! With `smooth(t) = t^2 * (3 - 2t)` and `t` clamped to `0..=1`:
//!
//! - **Linear**: `t = dot(q - start, d) / dot(d, d)`, `d = end - start`.
//!   `w = 1 - smooth(t)`.
//! - **Radial**: `l` is `q - center`, turned back by the angle. `r` is the
//!   length of `l / radius`, so the edge of the ellipse is at `r = 1`.
//!   `w = 1 - smooth((r - 1 + ramp) / ramp)`, where `ramp` is
//!   `feather / 100`, but not less than one pixel of the image (an
//!   anti-aliased edge).
//! - `invert` gives `1 - w`. The weight of a mask is the maximum of its
//!   shapes.
//!
//! A linear gradient with equal points has no direction. The pipeline drops
//! it, also when it is inverted.

use expose_core::buffer::{Rgba, WorkingImage};
use expose_core::color::{Mat3, luminance, mul_vec_f32};
use expose_core::develop::{BasicTone, Mask, MaskAdjustments, MaskShape};

use crate::error::{DevelopError, DevelopResult};
use crate::geometry::Geometry;
use crate::tone::{ToneLut, ToneMap, lut_delta};
use crate::white_balance::relative_white_balance_matrix;

/// Two gradient points that are closer than this on both axes are equal.
const EQUAL_POINTS: f32 = 1e-6;

/// The lowest radial distance in a division.
pub(crate) const MIN_RADIAL_DISTANCE: f32 = 1e-12;

/// The lowest width of a radial ramp, so that there is no division by 0.
pub(crate) const MIN_RAMP: f32 = 1e-6;

/// One active mask: the adjustments as a matrix and a LUT, and the shapes
/// that can have an effect.
#[derive(Debug, Clone)]
pub(crate) struct CompiledMask {
    pub(crate) id: u32,
    pub(crate) matrix: Option<[[f32; 3]; 3]>,
    pub(crate) tone_lut: Option<Box<ToneLut>>,
    shapes: Vec<MaskShape>,
}

impl CompiledMask {
    /// Compiles a validated mask. Returns `None` when the mask has no effect:
    /// it is off, it has no usable shape, or its adjustments are 0.
    pub(crate) fn new(mask: &Mask) -> DevelopResult<Option<Self>> {
        if !mask.enabled || mask.adjustments.is_identity() {
            return Ok(None);
        }
        let usable = mask.shapes.iter().filter(|shape| has_extent(shape));
        let shapes: Vec<MaskShape> = usable.cloned().collect();
        if shapes.is_empty() {
            return Ok(None);
        }
        let a = &mask.adjustments;
        let tone = ToneMap::from_sliders(&tone_sliders(a));
        Ok(Some(Self {
            id: mask.id,
            matrix: adjustment_matrix(a)?.map(|m| m.to_f32()),
            tone_lut: (!tone.is_identity()).then(|| tone.build_lut()),
            shapes,
        }))
    }

    /// The shapes for a source of the given size.
    pub(crate) fn place(&self, source: (u32, u32)) -> Vec<PlacedShape> {
        self.shapes
            .iter()
            .map(|shape| PlacedShape::new(shape, source))
            .collect()
    }

    /// The adjusted color at full weight.
    fn adjust(&self, mut rgb: [f32; 3]) -> [f32; 3] {
        if let Some(m) = &self.matrix {
            rgb = mul_vec_f32(m, rgb);
        }
        if let Some(lut) = &self.tone_lut {
            let ratio = lut_delta(lut, luminance(rgb)).exp2();
            rgb = rgb.map(|v| v * ratio);
        }
        rgb
    }
}

/// Returns `false` for a linear gradient with equal points.
fn has_extent(shape: &MaskShape) -> bool {
    match shape {
        MaskShape::Linear(s) => {
            (s.end[0] - s.start[0]).abs() > EQUAL_POINTS
                || (s.end[1] - s.start[1]).abs() > EQUAL_POINTS
        }
        MaskShape::Radial(_) => true,
    }
}

fn tone_sliders(a: &MaskAdjustments) -> BasicTone {
    BasicTone {
        exposure: a.exposure,
        contrast: a.contrast,
        highlights: a.highlights,
        shadows: a.shadows,
        whites: a.whites,
        blacks: a.blacks,
    }
}

/// The fused matrix `2^ev * white balance`, or `None` for the identity.
fn adjustment_matrix(a: &MaskAdjustments) -> DevelopResult<Option<Mat3>> {
    let mut matrix = None;
    if a.temperature != 0.0 || a.tint != 0.0 {
        let m = relative_white_balance_matrix(f64::from(a.temperature), f64::from(a.tint))
            .map_err(DevelopError::Settings)?;
        matrix = Some(m);
    }
    if a.exposure != 0.0 {
        let gain = f64::from(a.exposure).exp2();
        matrix = Some(Mat3::diagonal([gain; 3]) * matrix.unwrap_or(Mat3::IDENTITY));
    }
    Ok(matrix)
}

/// The relation between the pixels of an image and the source position.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct MaskPlacement {
    /// Size of the full source (at the resolution of the image).
    pub(crate) source: (u32, u32),
    /// Result pixel center to source position (see [`Geometry::affine`]).
    pub(crate) affine: [[f32; 3]; 2],
    /// The result pixel that is pixel (0, 0) of the image.
    pub(crate) origin: (u32, u32),
}

impl MaskPlacement {
    /// The placement of an image that starts at the result pixel `origin`.
    /// `geometry` is `None` when the result is the source.
    pub(crate) fn new(source: (u32, u32), geometry: Option<&Geometry>, origin: (u32, u32)) -> Self {
        Self {
            source,
            affine: geometry.map_or([[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]], Geometry::affine),
            origin,
        }
    }

    /// `1 / long edge` of the source: the size of one pixel.
    pub(crate) fn pixel(&self) -> f32 {
        #[allow(
            clippy::cast_precision_loss,
            reason = "image sizes are below 2^24 pixels per side"
        )]
        let long = self.source.0.max(self.source.1).max(1) as f32;
        1.0 / long
    }

    /// The source position of the center of image pixel `(x, y)`, in long
    /// edges. `pixel` is [`Self::pixel`].
    fn position(&self, x: u32, y: u32, pixel: f32) -> [f32; 2] {
        #[allow(
            clippy::cast_precision_loss,
            reason = "pixel indices are below 2^24 for supported image sizes"
        )]
        let (ox, oy) = (
            (x + self.origin.0) as f32 + 0.5,
            (y + self.origin.1) as f32 + 0.5,
        );
        let [[a, b, c], [d, e, f]] = self.affine;
        [(a * ox + b * oy + c) * pixel, (d * ox + e * oy + f) * pixel]
    }
}

/// A shape in long-edge units for one source size.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct PlacedShape {
    pub(crate) kind: PlacedKind,
    pub(crate) invert: bool,
}

/// The precomputed values of a [`PlacedShape`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum PlacedKind {
    /// `t = dot(q - start, axis)`.
    Linear { start: [f32; 2], axis: [f32; 2] },
    /// See the module documentation.
    Radial {
        center: [f32; 2],
        /// `(cos, sin)` of the angle.
        rotation: [f32; 2],
        inverse_radius: [f32; 2],
        /// The ramp width, `0..=1`.
        feather: f32,
    },
}

impl PlacedShape {
    #[allow(
        clippy::cast_possible_truncation,
        reason = "the shader uses f32, and the weights need no more precision"
    )]
    fn new(shape: &MaskShape, (width, height): (u32, u32)) -> Self {
        let long = f64::from(width.max(height).max(1));
        let scale = [f64::from(width) / long, f64::from(height) / long];
        let point = |p: [f32; 2]| [f64::from(p[0]) * scale[0], f64::from(p[1]) * scale[1]];
        match shape {
            MaskShape::Linear(s) => {
                let (start, end) = (point(s.start), point(s.end));
                let d = [end[0] - start[0], end[1] - start[1]];
                // Not 0: `CompiledMask::new` drops equal points.
                let length_squared = d[0] * d[0] + d[1] * d[1];
                Self {
                    kind: PlacedKind::Linear {
                        start: start.map(|v| v as f32),
                        axis: d.map(|v| (v / length_squared) as f32),
                    },
                    invert: s.invert,
                }
            }
            MaskShape::Radial(s) => {
                let (sin, cos) = f64::from(s.angle).to_radians().sin_cos();
                Self {
                    kind: PlacedKind::Radial {
                        center: point(s.center).map(|v| v as f32),
                        rotation: [cos as f32, sin as f32],
                        // Not 0: `validate` limits the radius.
                        inverse_radius: s.radius.map(|r| 1.0 / r),
                        feather: s.feather / 100.0,
                    },
                    invert: s.invert,
                }
            }
        }
    }

    /// The weight at the position `q`. `pixel` is the size of one pixel.
    fn weight(&self, q: [f32; 2], pixel: f32) -> f32 {
        let t = match self.kind {
            PlacedKind::Linear { start, axis } => {
                (q[0] - start[0]) * axis[0] + (q[1] - start[1]) * axis[1]
            }
            PlacedKind::Radial {
                center,
                rotation: [cos, sin],
                inverse_radius: [ix, iy],
                feather,
            } => {
                let d = [q[0] - center[0], q[1] - center[1]];
                // Turn back: the ellipse is turned clockwise (y points down).
                let nx = (cos * d[0] + sin * d[1]) * ix;
                let ny = (-sin * d[0] + cos * d[1]) * iy;
                let r = (nx * nx + ny * ny).sqrt();
                // The length of the gradient of r: the change of r for one
                // long edge. Times `pixel`, it is the width of one pixel.
                let (gx, gy) = (nx * ix, ny * iy);
                let slope = (gx * gx + gy * gy).sqrt() / r.max(MIN_RADIAL_DISTANCE);
                let ramp = feather.max(slope * pixel).max(MIN_RAMP);
                (r - 1.0 + ramp) / ramp
            }
        };
        let t = t.clamp(0.0, 1.0);
        let weight = 1.0 - t * t * (3.0 - 2.0 * t);
        if self.invert { 1.0 - weight } else { weight }
    }
}

/// The weight of a mask: the maximum of its shapes.
fn union_weight(shapes: &[PlacedShape], q: [f32; 2], pixel: f32) -> f32 {
    shapes
        .iter()
        .fold(0.0, |weight, shape| shape.weight(q, pixel).max(weight))
}

/// Applies `masks` in order to `image`, in place.
pub(crate) fn apply_masks_cpu(
    masks: &[CompiledMask],
    placement: &MaskPlacement,
    image: &mut WorkingImage,
) {
    if masks.is_empty() {
        return;
    }
    let placed: Vec<(&CompiledMask, Vec<PlacedShape>)> = masks
        .iter()
        .map(|mask| (mask, mask.place(placement.source)))
        .collect();
    let pixel_size = placement.pixel();
    for (y, row) in (0_u32..).zip(image.rows_mut()) {
        for (x, pixel) in (0_u32..).zip(row) {
            let q = placement.position(x, y, pixel_size);
            for (mask, shapes) in &placed {
                mix(mask, union_weight(shapes, q, pixel_size), pixel);
            }
        }
    }
}

/// Mixes the adjusted color into `pixel`. The two end cases keep the exact
/// bits, and they also give no NaN for infinite values.
fn mix(mask: &CompiledMask, weight: f32, pixel: &mut Rgba) {
    if weight <= 0.0 {
        return;
    }
    let rgb = [pixel[0], pixel[1], pixel[2]];
    let adjusted = mask.adjust(rgb);
    for c in 0..3 {
        pixel[c] = if weight >= 1.0 {
            adjusted[c]
        } else {
            rgb[c] * (1.0 - weight) + adjusted[c] * weight
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use expose_core::develop::{LinearGradient, RadialGradient};

    const SIZE: (u32, u32) = (200, 100);

    /// The weight at a point in source pixels of a 200 x 100 image.
    fn weight_at(shape: &MaskShape, x: f32, y: f32) -> f32 {
        let long = 200.0;
        PlacedShape::new(shape, SIZE).weight([x / long, y / long], 1.0 / long)
    }

    fn linear(start: [f32; 2], end: [f32; 2]) -> LinearGradient {
        LinearGradient {
            start,
            end,
            invert: false,
        }
    }

    fn close(a: f32, b: f32) {
        assert!((a - b).abs() < 1e-4, "{a} and {b}");
    }

    #[test]
    fn linear_weights_at_known_positions() {
        let s = MaskShape::Linear(linear([0.25, 0.5], [0.75, 0.5]));
        for (x, expected) in [
            (-50.0, 1.0),
            (50.0, 1.0),
            (75.0, 0.84375),
            (100.0, 0.5),
            (125.0, 0.15625),
            (150.0, 0.0),
            (900.0, 0.0),
        ] {
            close(weight_at(&s, x, 50.0), expected);
            // The lines of equal weight are vertical.
            close(weight_at(&s, x, 3.0), expected);
        }
        let inverted = MaskShape::Linear(LinearGradient {
            invert: true,
            ..linear([0.25, 0.5], [0.75, 0.5])
        });
        close(weight_at(&inverted, 75.0, 50.0), 0.15625);
    }

    #[test]
    fn linear_lines_are_perpendicular_in_pixels() {
        // (0, 0) to (100, 100) pixels in a 2:1 image.
        let s = MaskShape::Linear(linear([0.0, 0.0], [0.5, 1.0]));
        close(weight_at(&s, 50.0, 50.0), 0.5);
        close(weight_at(&s, 80.0, 20.0), 0.5);
        close(weight_at(&s, 0.0, 100.0), 0.5);
        close(weight_at(&s, 20.0, 30.0), weight_at(&s, 30.0, 20.0));
    }

    #[test]
    fn equal_points_select_nothing() {
        for (end, invert) in [
            ([0.5, 0.5], false),
            ([0.5, 0.5], true),
            ([0.5 + 1e-7, 0.5], false),
        ] {
            let mask = Mask {
                id: 1,
                shapes: vec![MaskShape::Linear(LinearGradient {
                    invert,
                    ..linear([0.5, 0.5], end)
                })],
                adjustments: MaskAdjustments {
                    exposure: 1.0,
                    ..MaskAdjustments::default()
                },
                ..Mask::default()
            };
            assert!(CompiledMask::new(&mask).unwrap().is_none());
        }
        // The smallest permitted distance is a finite, hard step.
        let s = MaskShape::Linear(linear([0.0, 0.5], [2e-6, 0.5]));
        close(weight_at(&s, -1.0, 50.0), 1.0);
        close(weight_at(&s, 1.0, 50.0), 0.0);
    }

    #[test]
    fn radial_feather_limits() {
        let radial = |feather| {
            MaskShape::Radial(RadialGradient {
                center: [0.5, 0.5],
                radius: [0.25, 0.125],
                feather,
                ..RadialGradient::default()
            })
        };
        // The ellipse has the radii 50 and 25 pixels.
        let hard = radial(0.0);
        for (x, y, expected) in [
            (100.0, 50.0, 1.0),
            (148.9, 50.0, 1.0),
            (149.5, 50.0, 0.5),
            (150.0, 50.0, 0.0),
            (100.0, 73.9, 1.0),
            (100.0, 74.5, 0.5),
            (100.0, 75.0, 0.0),
            (0.0, 0.0, 0.0),
        ] {
            close(weight_at(&hard, x, y), expected);
        }
        let soft = radial(100.0);
        close(weight_at(&soft, 100.0, 50.0), 1.0);
        close(weight_at(&soft, 125.0, 50.0), 0.5);
        close(weight_at(&soft, 100.0, 37.5), 0.5);
        close(weight_at(&soft, 150.0, 50.0), 0.0);
        let half = radial(50.0);
        close(weight_at(&half, 124.9, 50.0), 1.0);
        close(weight_at(&half, 137.5, 50.0), 0.5);
    }

    #[test]
    fn radial_angle_is_clockwise_in_pixels() {
        let s = MaskShape::Radial(RadialGradient {
            center: [0.5, 0.5],
            radius: [0.2, 0.05],
            angle: 45.0,
            feather: 0.0,
            invert: false,
        });
        // Clockwise with y down: the long axis goes to the lower right.
        close(weight_at(&s, 120.0, 70.0), 1.0);
        close(weight_at(&s, 80.0, 30.0), 1.0);
        close(weight_at(&s, 120.0, 30.0), 0.0);
        close(weight_at(&s, 80.0, 70.0), 0.0);
    }

    #[test]
    fn union_is_the_maximum() {
        let shapes = [
            MaskShape::Linear(linear([0.0, 0.5], [0.5, 0.5])),
            MaskShape::Linear(linear([1.0, 0.5], [0.5, 0.5])),
        ]
        .map(|s| PlacedShape::new(&s, SIZE));
        let at = |x: f32| union_weight(&shapes, [x / 200.0, 0.25], 1.0 / 200.0);
        close(at(0.0), 1.0);
        close(at(100.0), 0.0);
        close(at(150.0), 0.5);
        close(at(200.0), 1.0);
    }
}
