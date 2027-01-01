//! Times the full GPU develop with local masks at 2560 x 1600 (warm runs, the
//! data stays on the GPU), and the pipeline build.
//!
//! Run with: `cargo run -p expose-develop --release --example mask_benchmark`

use std::time::Instant;

use expose_core::buffer::WorkingImage;
use expose_core::develop::{
    BasicTone, DevelopSettings, LinearGradient, Mask, MaskAdjustments, MaskShape, RadialGradient,
};
use expose_develop::{DevelopError, DevelopTargets, Pipeline, SourceInfo};
use expose_gpu::{GpuContext, GpuContextOptions, GpuError, GpuImage, ImageFormat};

const WIDTH: u32 = 2560;
const HEIGHT: u32 = 1600;
const RUNS: usize = 21;

fn main() {
    if let Err(error) = pollster::block_on(run()) {
        eprintln!("benchmark failed: {error}");
        std::process::exit(1);
    }
}

fn settings(count: u32, tone_sliders: bool) -> DevelopSettings {
    let masks = (1..=count)
        .map(|id| Mask {
            id,
            // Both shapes cover much of the photo.
            shapes: vec![if id % 2 == 0 {
                MaskShape::Linear(LinearGradient {
                    start: [0.2, 0.1],
                    end: [0.8, 1.0],
                    invert: false,
                })
            } else {
                MaskShape::Radial(RadialGradient {
                    radius: [0.5, 0.4],
                    angle: 20.0,
                    ..RadialGradient::default()
                })
            }],
            adjustments: MaskAdjustments {
                exposure: 0.1,
                temperature: 10.0,
                shadows: if tone_sliders { 20.0 } else { 0.0 },
                ..MaskAdjustments::default()
            },
            ..Mask::default()
        })
        .collect();
    DevelopSettings {
        tone: BasicTone {
            exposure: 0.3,
            contrast: 20.0,
            ..BasicTone::default()
        },
        masks,
        ..DevelopSettings::default()
    }
}

fn median(mut times: Vec<f64>) -> f64 {
    times.sort_by(f64::total_cmp);
    times[times.len() / 2]
}

async fn run() -> Result<(), DevelopError> {
    let ctx = match GpuContext::new(GpuContextOptions::default()).await {
        Ok(ctx) => ctx,
        Err(GpuError::NoAdapter(reason)) => {
            println!("SKIPPED: no GPU adapter ({reason})");
            return Ok(());
        }
        Err(error) => return Err(error.into()),
    };
    let info = ctx.adapter_summary();
    println!("adapter: {} ({})", info.name, info.backend);
    let samples: Vec<f32> = (0..WIDTH as usize * HEIGHT as usize * 4)
        .map(|i| f32::from(u16::try_from(i % 4099).unwrap_or(0)) / 4096.0)
        .collect();
    let image = WorkingImage::from_interleaved(WIDTH, HEIGHT, &samples)?;
    let format = ImageFormat::Rgba32Float;
    let input = GpuImage::from_rgba_f32(&ctx, WIDTH, HEIGHT, format, image.as_slice()).await?;

    for tone_sliders in [false, true] {
        println!("\n{WIDTH}x{HEIGHT}, masks with tone sliders: {tone_sliders}");
        for count in [0, 1, 4, 16, 32] {
            let settings = settings(count, tone_sliders);
            let mut targets = DevelopTargets::new();
            let (mut build, mut develop) = (Vec::new(), Vec::new());
            for _ in 0..RUNS {
                let start = Instant::now();
                let pipeline = Pipeline::new(&settings, &SourceInfo::RENDERED)?;
                build.push(start.elapsed().as_secs_f64() * 1000.0);
                let start = Instant::now();
                pipeline
                    .develop_gpu(&ctx, &input, 1.0, &mut targets)
                    .await?;
                ctx.wait_idle()?;
                develop.push(start.elapsed().as_secs_f64() * 1000.0);
            }
            println!(
                "{count:2} masks: develop {:6.2} ms | pipeline build {:5.2} ms (medians)",
                median(develop),
                median(build)
            );
        }
    }
    Ok(())
}
