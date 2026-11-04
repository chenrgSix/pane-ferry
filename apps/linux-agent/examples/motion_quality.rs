//! Offline, test-owned scrolling pixels through the production encoder.
//! No display connection, controller lease or application capture is used.
use anyhow::{ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use paneferry_backend_x11::CapturedImage;
use paneferry_protocol::ColorMode;
use serde::Deserialize;
use serde_json::json;
use std::{fs, io::Write, path::Path, sync::Arc, time::Instant};

#[allow(dead_code)]
#[path = "../src/video.rs"]
mod video;

#[derive(Deserialize)]
struct Source {
    width: u32,
    height: u32,
    page_height: u32,
    offsets: Vec<u32>,
}
fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().collect();
    ensure!(
        args.len() == 5 || (args.len() == 6 && args[5] == "--idle-repair"),
        "motion_quality SOURCE NEW_OUTPUT FPS PERCENT [--idle-repair]"
    );
    let source = Path::new(&args[1]);
    let output = Path::new(&args[2]);
    ensure!(!output.exists(), "output must be new");
    let fps: u8 = args[3].parse()?;
    let percent: u8 = args[4].parse()?;
    ensure!([30, 60].contains(&fps) && [25, 100].contains(&percent));
    let spec: Source = serde_json::from_slice(&fs::read(source.join("source.json"))?)?;
    paneferry_protocol::dimensions(spec.width, spec.height)?;
    ensure!(spec.page_height <= 8192 && spec.page_height >= spec.height);
    ensure!(!spec.offsets.is_empty() && spec.offsets.len() <= 256);
    let page = fs::read(source.join("page.bgrx"))?;
    let row = spec.width as usize * 4;
    ensure!(page.len() == row * spec.page_height as usize);
    fs::create_dir(output)?;
    for color in [ColorMode::FullAligned, ColorMode::FullLuma] {
        let name = if color == ColorMode::FullAligned {
            "v2"
        } else {
            "v3"
        };
        let mut encoder = video::Encoder::software_colored(
            spec.width,
            spec.height,
            1,
            fps,
            video::Format::Bgrx,
            color,
        )?;
        encoder.set_bitrate_percent(percent);
        let size = color.dimensions(spec.width, spec.height)?;
        let mut packets = fs::File::create(output.join(format!("{name}.jsonl")))?;
        for (index, &offset) in spec.offsets.iter().enumerate() {
            if args.len() == 6 && index == 128 {
                encoder.set_bitrate_percent(100);
            }
            ensure!(offset <= spec.page_height - spec.height);
            let image = Arc::new(video::Frame::from(CapturedImage {
                width: spec.width,
                height: spec.height,
                data: page[offset as usize * row..(offset + spec.height) as usize * row].to_vec(),
                bpp: 32,
                pad: 32,
                little: true,
                masks: (0xff0000, 0xff00, 0xff),
            }));
            let start = Instant::now();
            let packet = encoder.encode_frame(&image)?;
            let elapsed = start.elapsed().as_secs_f64() * 1000.0;
            writeln!(
                packets,
                "{}",
                json!({"index":index,"color":color,
                "width":spec.width,"height":spec.height,"encoded_width":size.0,"encoded_height":size.1,
                "stream_id":encoder.stream,"key_frame":packet.keyframe,"frame_id":index+1,
                "encode_ms":elapsed,"bytes":packet.bytes.len(),"data":STANDARD.encode(packet.bytes)})
            )?;
        }
    }
    Ok(())
}
