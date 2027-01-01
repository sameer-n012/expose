//! GPU kernel of the local masks. The CPU reference is in `mask.rs`.
//!
//! One pass applies as many masks as its parameter block can hold. The block
//! has the largest size that WebGPU guarantees for a uniform buffer binding
//! (64 KiB). It has a header for each mask, and a data area for the tone
//! LUTs (8 KiB each) and the shapes (48 bytes each).
//!
//! - Masks with tone sliders: 7 in one pass.
//! - Masks with only exposure, temperature, and tint need no LUT: 32 (the
//!   maximum) in one pass, with up to 1320 shapes together.

use bytemuck::{Pod, Zeroable};
use expose_core::color::REC2020_LUMINANCE;
use expose_core::develop::{MAX_MASK_SHAPES, MAX_MASKS};
use expose_gpu::Kernel;

use crate::error::{DevelopError, DevelopResult};
use crate::mask::{
    CompiledMask, MIN_RADIAL_DISTANCE, MIN_RAMP, MaskPlacement, PlacedKind, PlacedShape,
};
use crate::tone::{
    LUMINANCE_FLOOR, MID_GRAY, TONE_LUT_MIN_EV, TONE_LUT_SAMPLES_PER_EV, TONE_LUT_SIZE,
};

/// The mask kernel. One input: the image after the tone stages. Same output
/// size. Parameters: [`MaskParams`].
pub(crate) const MASK_KERNEL: Kernel = Kernel {
    name: "expose-develop/mask-v1",
    source: include_str!("shaders/mask.wgsl"),
};

const FLAG_MATRIX: u32 = 1;
const FLAG_TONE: u32 = 2;
const KIND_RADIAL: f32 = 1.0;

/// The size of the full block in `vec4` values (64 KiB).
const BLOCK_VEC4: usize = 65536 / 16;
/// The values before the masks.
const HEAD_VEC4: usize = 6;
const MASK_VEC4: usize = 4;
const DATA_VEC4: usize = BLOCK_VEC4 - HEAD_VEC4 - MAX_MASKS * MASK_VEC4;
const LUT_VEC4: usize = TONE_LUT_SIZE / 4;
const SHAPE_VEC4: usize = 3;

// Each mask must fit in an empty block.
const _: () = assert!(LUT_VEC4 + MAX_MASK_SHAPES * SHAPE_VEC4 <= DATA_VEC4);
const _: () = assert!(size_of::<MaskParams>() == 65536);

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct MaskHeader {
    matrix: [[f32; 4]; 3],
    info: [u32; 4],
}

/// The parameter block of [`MASK_KERNEL`]. The layout matches the WGSL
/// `Params` struct.
#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
pub(crate) struct MaskParams {
    row_x: [f32; 4],
    row_y: [f32; 4],
    origin: [u32; 4],
    tone: [f32; 4],
    luma: [f32; 4],
    limits: [f32; 4],
    masks: [MaskHeader; MAX_MASKS],
    data: [[f32; 4]; DATA_VEC4],
}

impl MaskParams {
    fn new(placement: &MaskPlacement) -> Box<Self> {
        let mut p = Box::new(Self::zeroed());
        let [[a, b, c], [d, e, f]] = placement.affine;
        p.row_x = [a, b, c, placement.pixel()];
        p.row_y = [d, e, f, 0.0];
        p.origin = [placement.origin.0, placement.origin.1, 0, 0];
        p.tone = [
            TONE_LUT_MIN_EV,
            TONE_LUT_SAMPLES_PER_EV,
            LUMINANCE_FLOOR,
            MID_GRAY,
        ];
        let [lr, lg, lb] = REC2020_LUMINANCE;
        p.luma = [lr, lg, lb, 0.0];
        p.limits = [MIN_RADIAL_DISTANCE, MIN_RAMP, 0.0, 0.0];
        p
    }
}

/// A parameter block that is not yet full.
struct Batch {
    params: Box<MaskParams>,
    masks: usize,
    data: usize,
}

impl Batch {
    fn new(placement: &MaskPlacement) -> Self {
        Self {
            params: MaskParams::new(placement),
            masks: 0,
            data: 0,
        }
    }

    /// Adds a mask. Returns `false`, with no change, when it does not fit.
    fn push(&mut self, mask: &CompiledMask, shapes: &[PlacedShape]) -> bool {
        let lut_len = if mask.tone_lut.is_some() { LUT_VEC4 } else { 0 };
        let lut_start = self.data;
        let shape_start = lut_start + lut_len;
        let end = shape_start + shapes.len() * SHAPE_VEC4;
        let p = &mut *self.params;
        let (Some(header), Some(data)) =
            (p.masks.get_mut(self.masks), p.data.get_mut(lut_start..end))
        else {
            return false;
        };
        let (lut_data, shape_data) = data.split_at_mut(lut_len);
        let mut flags = 0;
        if let Some(m) = &mask.matrix {
            flags |= FLAG_MATRIX;
            header.matrix = m.map(|row| [row[0], row[1], row[2], 0.0]);
        }
        if let Some(lut) = &mask.tone_lut {
            flags |= FLAG_TONE;
            for (dst, src) in lut_data.iter_mut().zip(lut.chunks_exact(4)) {
                dst.copy_from_slice(src);
            }
        }
        for (dst, shape) in shape_data.chunks_exact_mut(SHAPE_VEC4).zip(shapes) {
            dst.copy_from_slice(&pack_shape(shape));
        }
        #[allow(
            clippy::cast_possible_truncation,
            reason = "all values are indices in a block of 4096 values"
        )]
        let info = [
            flags,
            lut_start as u32,
            shape_start as u32,
            shapes.len() as u32,
        ];
        header.info = info;
        self.data = end;
        self.masks += 1;
        // The mask count that the shader reads.
        p.origin[2] += 1;
        true
    }
}

fn pack_shape(shape: &PlacedShape) -> [[f32; 4]; SHAPE_VEC4] {
    let invert = if shape.invert { 1.0 } else { 0.0 };
    match shape.kind {
        PlacedKind::Linear { start, axis } => [
            [start[0], start[1], axis[0], axis[1]],
            [0.0; 4],
            [0.0, invert, 0.0, 0.0],
        ],
        PlacedKind::Radial {
            center,
            rotation,
            inverse_radius,
            feather,
        } => [
            [center[0], center[1], rotation[0], rotation[1]],
            [inverse_radius[0], inverse_radius[1], feather, 0.0],
            [KIND_RADIAL, invert, 0.0, 0.0],
        ],
    }
}

/// The parameter blocks for `masks`, one for each pass, in order.
pub(crate) fn mask_passes(
    masks: &[CompiledMask],
    placement: &MaskPlacement,
) -> DevelopResult<Vec<Box<MaskParams>>> {
    let mut passes = Vec::new();
    let mut batch = Batch::new(placement);
    for mask in masks {
        let shapes = mask.place(placement.source);
        if !batch.push(mask, &shapes) {
            let full = std::mem::replace(&mut batch, Batch::new(placement));
            passes.push(full.params);
            if !batch.push(mask, &shapes) {
                return Err(DevelopError::Internal("a mask does not fit in one pass"));
            }
        }
    }
    if batch.masks > 0 {
        passes.push(batch.params);
    }
    Ok(passes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use expose_core::develop::{Mask, MaskAdjustments, MaskShape, RadialGradient};

    fn masks(count: u32, adjustments: &MaskAdjustments, shapes: usize) -> Vec<CompiledMask> {
        (1..=count)
            .map(|id| {
                CompiledMask::new(&Mask {
                    id,
                    shapes: vec![MaskShape::Radial(RadialGradient::default()); shapes],
                    adjustments: adjustments.clone(),
                    ..Mask::default()
                })
                .unwrap()
                .unwrap()
            })
            .collect()
    }

    #[test]
    fn masks_are_packed_in_few_passes() {
        let placement = MaskPlacement::new((30, 20), None, (0, 0));
        let counts = |masks: &[CompiledMask]| -> Vec<u32> {
            mask_passes(masks, &placement)
                .unwrap()
                .iter()
                .map(|p| p.origin[2])
                .collect()
        };
        let linear = MaskAdjustments {
            exposure: 1.0,
            tint: 5.0,
            ..MaskAdjustments::default()
        };
        let tone = MaskAdjustments {
            shadows: 10.0,
            ..MaskAdjustments::default()
        };
        assert!(counts(&[]).is_empty());
        assert_eq!(counts(&masks(32, &linear, MAX_MASK_SHAPES)), [32]);
        assert_eq!(counts(&masks(7, &tone, MAX_MASK_SHAPES)), [7]);
        assert_eq!(counts(&masks(32, &tone, 1)), [7, 7, 7, 7, 4]);
    }

    #[test]
    fn wgsl_uses_the_same_constants() {
        let src = MASK_KERNEL.source;
        for text in [
            format!("const FLAG_MATRIX: u32 = {FLAG_MATRIX}u;"),
            format!("const FLAG_TONE: u32 = {FLAG_TONE}u;"),
            format!("const KIND_RADIAL: u32 = {KIND_RADIAL}u;"),
            format!("const TONE_LUT_SIZE: u32 = {TONE_LUT_SIZE}u;"),
            format!("const SHAPE_VEC4: u32 = {SHAPE_VEC4}u;"),
            format!("masks: array<Mask, {MAX_MASKS}>"),
            format!("data: array<vec4<f32>, {DATA_VEC4}>"),
        ] {
            assert!(src.contains(&text), "{text}");
        }
    }
}
