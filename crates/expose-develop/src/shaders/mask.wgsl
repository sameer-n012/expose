// Local mask kernel (version 1).
//
// One pass applies several masks in list order. The CPU reference is
// `apply_masks_cpu` in `mask.rs`. Keep the two in agreement.
//
// For each mask: the weight is the maximum of its shapes at the source
// position of the pixel. Then the matrix, the tone LUT, and the mix. Alpha
// is copied.
//
// Kernel contract: see `expose-gpu` `kernel.rs`.

const FLAG_MATRIX: u32 = 1u;
const FLAG_TONE: u32 = 2u;

const KIND_RADIAL: u32 = 1u;

const TONE_LUT_SIZE: u32 = 2048u;
const SHAPE_VEC4: u32 = 3u;

struct Mask {
    // Rows of the RGB matrix (w is unused).
    m0: vec4<f32>,
    m1: vec4<f32>,
    m2: vec4<f32>,
    // x: flags, y: index of the tone LUT in `data`, z: index of the first
    // shape in `data`, w: number of shapes.
    info: vec4<u32>,
}

struct Params {
    // (a, b, c, pixel size): s.x = a * ox + b * oy + c. The pixel size is
    // 1 / long edge of the source.
    row_x: vec4<f32>,
    // (d, e, f, unused): s.y = d * ox + e * oy + f.
    row_y: vec4<f32>,
    // x, y: the result pixel of image pixel (0, 0). z: number of masks.
    // w: unused.
    origin: vec4<u32>,
    // x: lowest e of the LUT, y: LUT samples per EV, z: luminance floor,
    // w: mid gray.
    tone: vec4<f32>,
    // xyz: luminance weights. w: unused.
    luma: vec4<f32>,
    // x: lowest radial distance, y: lowest ramp. z, w: unused.
    limits: vec4<f32>,
    masks: array<Mask, 32>,
    // Tone LUTs (512 vec4 each) and shapes (SHAPE_VEC4 vec4 each).
    //
    // Shape, linear: (start.xy, axis.xy), unused, (kind, invert, 0, 0).
    // Shape, radial: (center.xy, cos, sin), (1 / radius.xy, feather, 0),
    // (kind, invert, 0, 0).
    data: array<vec4<f32>, 3962>,
}

@group(0) @binding(0) var input_image: texture_2d<f32>;
@group(0) @binding(1) var output_image: texture_storage_2d<OUTPUT_FORMAT, write>;
@group(0) @binding(2) var<uniform> params: Params;

fn tone_lut_at(base: u32, i: u32) -> f32 {
    return params.data[base + (i >> 2u)][i & 3u];
}

// log2 of the luminance ratio. Same as `tone::lut_delta`.
fn tone_delta(base: u32, y: f32) -> f32 {
    let e = log2(max(y, params.tone.z) / params.tone.w);
    let t = clamp((e - params.tone.x) * params.tone.y, 0.0, f32(TONE_LUT_SIZE - 1u));
    let i = min(u32(floor(t)), TONE_LUT_SIZE - 2u);
    let f = t - f32(i);
    let a = tone_lut_at(base, i);
    let b = tone_lut_at(base, i + 1u);
    return a + f * (b - a);
}

// Same as `PlacedShape::weight`. `q` is in long edges of the source.
fn shape_weight(index: u32, q: vec2<f32>) -> f32 {
    let a = params.data[index];
    let b = params.data[index + 1u];
    let info = params.data[index + 2u];
    let d = q - a.xy;
    var t: f32;
    if (u32(info.x) == KIND_RADIAL) {
        let nx = (a.z * d.x + a.w * d.y) * b.x;
        let ny = (-a.w * d.x + a.z * d.y) * b.y;
        let r = sqrt(nx * nx + ny * ny);
        let gx = nx * b.x;
        let gy = ny * b.y;
        let slope = sqrt(gx * gx + gy * gy) / max(r, params.limits.x);
        let ramp = max(max(b.z, slope * params.row_x.w), params.limits.y);
        t = (r - 1.0 + ramp) / ramp;
    } else {
        t = d.x * a.z + d.y * a.w;
    }
    t = clamp(t, 0.0, 1.0);
    let weight = 1.0 - t * t * (3.0 - 2.0 * t);
    return select(weight, 1.0 - weight, info.y > 0.5);
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
    let size = textureDimensions(output_image);
    if (id.x >= size.x || id.y >= size.y) {
        return;
    }
    let pixel = vec2<i32>(id.xy);
    let color = textureLoad(input_image, pixel, 0);
    var rgb = color.rgb;

    let ox = f32(id.x + params.origin.x) + 0.5;
    let oy = f32(id.y + params.origin.y) + 0.5;
    let q = vec2<f32>(
        params.row_x.x * ox + params.row_x.y * oy + params.row_x.z,
        params.row_y.x * ox + params.row_y.y * oy + params.row_y.z,
    ) * params.row_x.w;

    for (var k = 0u; k < params.origin.z; k = k + 1u) {
        let info = params.masks[k].info;
        var weight = 0.0;
        for (var s = 0u; s < info.w; s = s + 1u) {
            weight = max(weight, shape_weight(info.z + s * SHAPE_VEC4, q));
        }
        if (weight <= 0.0) {
            continue;
        }
        var adjusted = rgb;
        if ((info.x & FLAG_MATRIX) != 0u) {
            let m0 = params.masks[k].m0;
            let m1 = params.masks[k].m1;
            let m2 = params.masks[k].m2;
            adjusted = vec3<f32>(
                m0.x * rgb.x + m0.y * rgb.y + m0.z * rgb.z,
                m1.x * rgb.x + m1.y * rgb.y + m1.z * rgb.z,
                m2.x * rgb.x + m2.y * rgb.y + m2.z * rgb.z,
            );
        }
        if ((info.x & FLAG_TONE) != 0u) {
            let y = params.luma.x * adjusted.x + params.luma.y * adjusted.y
                + params.luma.z * adjusted.z;
            adjusted = adjusted * exp2(tone_delta(info.y, y));
        }
        if (weight >= 1.0) {
            rgb = adjusted;
        } else {
            rgb = rgb * (1.0 - weight) + adjusted * weight;
        }
    }

    textureStore(output_image, pixel, vec4<f32>(rgb, color.a));
}
