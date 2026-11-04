use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};

/// Full chroma is carried as three full-resolution planes in a negotiated H.264
/// NV12 atlas. This is not an H.264 High 4:4:4 bitstream and is still lossy.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ColorMode {
    #[default]
    #[serde(rename = "420")]
    Compatible,
    #[serde(rename = "444-atlas-v1")]
    Full,
    #[serde(rename = "444-atlas-v2")]
    FullAligned,
    #[serde(rename = "444-atlas-v3")]
    FullLuma,
}
impl ColorMode {
    pub fn is_full(self) -> bool {
        self != Self::Compatible
    }
    /// V2 carries V in NV12 chroma, whose prediction vectors have half the
    /// source scale. V3 carries all three planes in luma. Large canvases keep
    /// v2 packing to respect existing decoder and 90 Hz timestamp limits.
    pub fn uses_luma_planes(self, width: u32, height: u32) -> bool {
        let w = u64::from(width) + u64::from(width % 2);
        let h = u64::from(height) + u64::from(height % 2);
        self == Self::FullLuma && h * 3 <= 4096 && w * h * 3 <= 15_000_000
    }
    pub fn dimensions(self, width: u32, height: u32) -> Result<(u32, u32)> {
        crate::dimensions(width, height)?;
        let (w, h) = (width + width % 2, height + height % 2);
        if self == Self::Compatible {
            return Ok((w, h));
        }
        if self.uses_luma_planes(width, height) {
            return Ok((w, h * 3));
        }
        // Preserve source-row adjacency for motion prediction. The v1 width
        // clamp folds wide source rows through unrelated carrier rows.
        // Tall sources retain the v1 shape to stay within decoder limits.
        if matches!(self, Self::FullAligned | Self::FullLuma) && h <= 2048 {
            ensure!(
                w as u64 * h as u64 * 2 <= 16_000_000,
                "color_mode_unavailable"
            );
            return Ok((w, h * 2));
        }
        // Two full planes occupy the carrier's Y plane; the third occupies UV.
        // Keep width <= 4096 rather than doubling a wide desktop to 5K/8K.
        let ew = (w * 2).min(4096);
        let rows = (2 * w * h).div_ceil(ew);
        let eh = rows + rows % 2;
        ensure!(
            eh <= 4096 && ew as u64 * eh as u64 <= 16_000_000,
            "color_mode_unavailable"
        );
        Ok((ew, eh))
    }
}

pub fn atlas_into(bgra: &[u8], width: u32, height: u32, output: &mut Vec<u8>) -> Result<()> {
    atlas_into_mode(ColorMode::Full, bgra, width, height, output)
}

pub fn atlas_into_mode(
    mode: ColorMode,
    bgra: &[u8],
    width: u32,
    height: u32,
    output: &mut Vec<u8>,
) -> Result<()> {
    ensure!(mode.is_full(), "atlas requires full chroma");
    let (ew, eh) = mode.dimensions(width, height)?;
    ensure!(
        bgra.len() == width as usize * height as usize * 4,
        "invalid BGRA frame"
    );
    let (w, h) = (width + width % 2, height + height % 2);
    let count = (w * h) as usize;
    let area = (ew * eh) as usize;
    let v = if mode.uses_luma_planes(width, height) {
        count * 2
    } else {
        area
    };
    output.resize(area * 3 / 2, 128);
    output.fill(128);
    for y in 0..h {
        for x in 0..w {
            let offset = (y.min(height - 1) * width + x.min(width - 1)) as usize * 4;
            let (b, g, r) = (
                bgra[offset] as i32,
                bgra[offset + 1] as i32,
                bgra[offset + 2] as i32,
            );
            let i = (y * w + x) as usize;
            output[i] = (((66 * r + 129 * g + 25 * b + 128) >> 8) + 16) as u8;
            output[count + i] = (((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128) as u8;
            output[v + i] = (((112 * r - 94 * g - 18 * b + 128) >> 8) + 128) as u8;
        }
    }
    Ok(())
}

/// Pack full-resolution, limited-range BT.601 planes into the same NV12 wire
/// carrier as the RGB converter. Row padding is never treated as visible data.
pub fn atlas_from_y444_into(
    mode: ColorMode,
    planes: [&[u8]; 3],
    stride: usize,
    width: u32,
    height: u32,
    output: &mut Vec<u8>,
) -> Result<()> {
    let (ew, eh) = mode.dimensions(width, height)?;
    ensure!(mode.is_full(), "atlas requires full chroma");
    ensure!(
        stride >= width as usize && stride <= 8192,
        "invalid chroma stride"
    );
    let required = (height as usize - 1) * stride + width as usize;
    ensure!(
        planes.iter().all(|p| p.len() >= required),
        "incomplete chroma plane"
    );
    let (w, h) = (width + width % 2, height + height % 2);
    let count = (w * h) as usize;
    let area = (ew * eh) as usize;
    let v = if mode.uses_luma_planes(width, height) {
        count * 2
    } else {
        area
    };
    output.resize(area * 3 / 2, 128);
    output.fill(128);
    for (index, plane) in planes.into_iter().enumerate() {
        let start = [0, count, v][index];
        for row in 0..h {
            let source = row.min(height - 1) as usize * stride;
            let target = start + row as usize * w as usize;
            output[target..target + width as usize]
                .copy_from_slice(&plane[source..source + width as usize]);
            if width != w {
                output[target + width as usize] = plane[source + width as usize - 1];
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn padded_planar_input_matches_rgb_atlas_and_replicates_only_visible_edges() {
        for mode in [ColorMode::Full, ColorMode::FullAligned, ColorMode::FullLuma] {
            for (width, height) in [(3, 5), (64, 48), (35, 2049), (641, 483)] {
                let stride = width as usize + 9;
                let mut planes = vec![vec![17u8; stride * height as usize]; 3];
                let mut rgb = Vec::new();
                for y in 0..height {
                    for x in 0..width {
                        let red = (x + y) % 2 == 0;
                        rgb.extend_from_slice(if red {
                            &[0, 0, 255, 0]
                        } else {
                            &[255, 0, 0, 0]
                        });
                        let values = if red { [82, 90, 240] } else { [41, 240, 110] };
                        for c in 0..3 {
                            planes[c][y as usize * stride + x as usize] = values[c];
                        }
                    }
                }
                let (mut expected, mut actual) = (Vec::new(), Vec::new());
                atlas_into_mode(mode, &rgb, width, height, &mut expected).unwrap();
                atlas_from_y444_into(
                    mode,
                    [&planes[0], &planes[1], &planes[2]],
                    stride,
                    width,
                    height,
                    &mut actual,
                )
                .unwrap();
                assert_eq!(actual, expected, "{width}x{height} {mode:?}");
                assert!(atlas_from_y444_into(
                    mode,
                    [&planes[0], &planes[1], &planes[2]],
                    width as usize - 1,
                    width,
                    height,
                    &mut actual
                )
                .is_err());
            }
        }
    }
    #[test]
    fn atlas_keeps_every_chroma_sample_and_replicates_odd_edges() {
        for mode in [ColorMode::Full, ColorMode::FullAligned, ColorMode::FullLuma] {
            for (w, h) in [(1, 1), (3, 5), (16, 8), (2560, 1440), (33, 2049)] {
                let mut pixels = Vec::new();
                for i in 0..w * h {
                    pixels.extend_from_slice(if i % 2 == 0 {
                        &[0, 0, 255, 255]
                    } else {
                        &[255, 0, 0, 255]
                    });
                }
                let mut data = Vec::new();
                atlas_into_mode(mode, &pixels, w, h, &mut data).unwrap();
                let (ew, eh) = mode.dimensions(w, h).unwrap();
                let pw = w + w % 2;
                let ph = h + h % 2;
                let n = (pw * ph) as usize;
                let v = if mode.uses_luma_planes(w, h) {
                    n * 2
                } else {
                    (ew * eh) as usize
                };
                for y in 0..ph {
                    for x in 0..pw {
                        let i = (y * pw + x) as usize;
                        let red = (y.min(h - 1) * w + x.min(w - 1)) % 2 == 0;
                        assert_eq!(
                            (data[i], data[n + i], data[v + i]),
                            if red { (82, 90, 240) } else { (41, 240, 110) }
                        );
                    }
                }
            }
        }
    }
    #[test]
    fn luma_planes_keep_motion_scale_and_legacy_large_canvas_bounds() {
        let mode = ColorMode::FullLuma;
        assert_eq!(mode.dimensions(1536, 752).unwrap(), (1536, 2256));
        assert_eq!(mode.dimensions(1471, 809).unwrap(), (1472, 2430));
        assert_eq!(mode.dimensions(3, 5).unwrap(), (4, 18));
        for (w, h) in [
            (4096, 1364),
            (2560, 1440),
            (1, 1365),
            (1602, 2049),
            (1920, 4096),
        ] {
            assert!(!mode.uses_luma_planes(w, h));
            assert_eq!(
                mode.dimensions(w, h).unwrap(),
                ColorMode::FullAligned.dimensions(w, h).unwrap()
            );
        }
        let mut data = Vec::new();
        atlas_into_mode(mode, &[0, 0, 255, 255].repeat(3 * 5), 3, 5, &mut data).unwrap();
        let area = 4 * 18;
        assert!(
            data[area..].iter().all(|&v| v == 128),
            "unused UV must be neutral data"
        );
        assert_eq!(
            serde_json::from_str::<ColorMode>("\"444-atlas-v3\"").unwrap(),
            mode
        );
    }
    #[test]
    fn aligned_rows_preserve_spatial_neighbors_and_bound_tall_carriers() {
        assert!(ColorMode::FullAligned.dimensions(4095, 1953).is_err());
        assert_eq!(
            ColorMode::FullAligned.dimensions(2561, 1391).unwrap(),
            (2562, 2784)
        );
        assert_eq!(
            ColorMode::Full.dimensions(2561, 1391).unwrap(),
            (4096, 1742)
        );
        for (w, h) in [(4096, 1900), (1602, 2049), (1920, 4096), (1, 4096)] {
            let (ew, eh) = ColorMode::FullAligned.dimensions(w, h).unwrap();
            assert!(ew <= 4096 && eh <= 4096 && ew as u64 * eh as u64 <= 16_000_000);
            if h > 2048 {
                assert_eq!((ew, eh), ColorMode::Full.dimensions(w, h).unwrap());
            }
        }
    }
}
