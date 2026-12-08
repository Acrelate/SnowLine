#!/usr/bin/env python3
"""Generate an edge-aware grayscale depth map (data/tianji_depth.jpg) from data/tianji_vista.jpg.

Depth encoding (0..255 grayscale, 1024x576, <= 120 KB):
  - Sky pixels:                     255       (1.00 = infinity / farthest)
  - Distant mountain peaks/spires:  185..235  (0.72..0.92)
  - Mid alpine ridges & flanks:     105..175  (0.41..0.68)
  - Lower valley floor / foothills:  30..95   (0.12..0.37)

Uses pure Pillow + NumPy (no OpenCV/SciPy required):
  1. Bottom-up connected mountain segmentation + top-down connected sky verification:
     every floating cloud underside in the sky is guaranteed to be 255, every snow
     pocket inside the mountains stays terrain, and the mountain skyline is pixel-sharp.
  2. Smooth 2D perspective depth field + atmospheric haze cue (lifted blue shadows on
     far peaks vs deep darks on nearer ridges/pines) + anatomical depth anchors for
     Grand Crest's spires, mid-ground ridges, turquoise lake valley, and foreground slopes.
  3. O(N) edge-preserving Guided Filter (He et al.) strictly on the terrain region
     (sky restored to exact 255 afterward) so both skyline and internal ridge
     silhouettes have crisp depth transitions with zero halo bleed into the sky.
"""

from collections import deque
from pathlib import Path
import numpy as np
from PIL import Image


ROOT = Path(__file__).resolve().parent.parent
SRC_PATH = ROOT / "data" / "tianji_vista.jpg"
OUT_PATH = ROOT / "data" / "tianji_depth.jpg"
OUT_W, OUT_H = 1024, 576


def box_filter(img: np.ndarray, r: int) -> np.ndarray:
    """Fast O(N) 2D box mean filter using integral images (edge-padded)."""
    pad = np.pad(img, ((r, r), (r, r)), mode="edge")
    cs = np.cumsum(pad, axis=1, dtype=np.float64)
    cs = np.pad(cs, ((0, 0), (1, 0)), mode="constant", constant_values=0.0)
    h_sum = cs[:, 2 * r + 1 :] - cs[:, : -(2 * r + 1)]
    vs = np.cumsum(h_sum, axis=0, dtype=np.float64)
    vs = np.pad(vs, ((1, 0), (0, 0)), mode="constant", constant_values=0.0)
    v_sum = vs[2 * r + 1 :, :] - vs[: -(2 * r + 1), :]
    area = float((2 * r + 1) * (2 * r + 1))
    return (v_sum / area).astype(np.float32)


def guided_filter(guide: np.ndarray, src: np.ndarray, r: int = 14, eps: float = 1e-3) -> np.ndarray:
    """Edge-preserving Guided Filter (He et al. 2010) in pure NumPy."""
    mean_i = box_filter(guide, r)
    mean_p = box_filter(src, r)
    mean_ip = box_filter(guide * src, r)
    cov_ip = mean_ip - mean_i * mean_p
    mean_ii = box_filter(guide * guide, r)
    var_i = mean_ii - mean_i * mean_i
    a = cov_ip / (var_i + eps)
    b = mean_p - a * mean_i
    mean_a = box_filter(a, r)
    mean_b = box_filter(b, r)
    return mean_a * guide + mean_b


def flood_fill_from_row(mask: np.ndarray, start_row: int) -> np.ndarray:
    """4-connected flood fill over `mask` seeded from `start_row`."""
    h, w = mask.shape
    vis = np.zeros((h, w), dtype=bool)
    q = deque()
    for x in range(w):
        if mask[start_row, x]:
            vis[start_row, x] = True
            q.append((start_row, x))
    while q:
        y, x = q.popleft()
        if y > 0 and not vis[y - 1, x] and mask[y - 1, x]:
            vis[y - 1, x] = True
            q.append((y - 1, x))
        if y + 1 < h and not vis[y + 1, x] and mask[y + 1, x]:
            vis[y + 1, x] = True
            q.append((y + 1, x))
        if x > 0 and not vis[y, x - 1] and mask[y, x - 1]:
            vis[y, x - 1] = True
            q.append((y, x - 1))
        if x + 1 < w and not vis[y, x + 1] and mask[y, x + 1]:
            vis[y, x + 1] = True
            q.append((y, x + 1))
    return vis


def compute_sky_mask(rgb: np.ndarray) -> np.ndarray:
    """Segment sky cleanly with bottom-up mountain connectivity + top-down sky connectivity."""
    h, w, _ = rgb.shape
    r, g, b = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]
    lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
    min_c = np.minimum(np.minimum(r, g), b)

    gx = np.abs(np.diff(lum, axis=1, prepend=lum[:, :1]))
    gy = np.abs(np.diff(lum, axis=0, prepend=lum[:1, :]))
    grad = np.hypot(gx, gy)

    y_grid = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]

    # Sky pixels: bright blue sky or bright clouds in upper 44% of the panorama
    lum_thr = 0.770 + 0.115 * np.clip((y_grid - 0.14) / 0.24, 0.0, 1.0)
    min_thr = 0.670 + 0.125 * np.clip((y_grid - 0.14) / 0.24, 0.0, 1.0)

    is_blue_sky = (b - r > 0.055) & (lum > 0.73) & (min_c > 0.60) & (y_grid < 0.35)
    is_bright_sky = (lum > lum_thr) & (min_c > min_thr) & (y_grid < 0.43)
    not_sharp_edge = (grad < 0.070) | (y_grid < 0.13)

    sky_cand = (is_blue_sky | is_bright_sky) & not_sharp_edge
    # Top 12% is strictly sky/clouds (tallest spire tip starts around y=14.5%)
    sky_cand |= (y_grid < 0.12)

    # Step 1: Flood-fill terrain from bottom edge y = h - 1.
    # This automatically eliminates ALL floating grey cloud undersides in the upper sky!
    terrain = flood_fill_from_row(~sky_cand, h - 1)

    # Step 2: Flood-fill sky from top edge y = 0 through ~terrain.
    # This automatically closes any bright sunlit snow pockets enclosed inside the mountains!
    sky = flood_fill_from_row(~terrain, 0)

    return sky


def build_depth_map(rgb: np.ndarray) -> np.ndarray:
    """Construct edge-aware depth map in [0..255] uint8."""
    h, w, _ = rgb.shape
    r, g, b = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]
    lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
    min_c = np.minimum(np.minimum(r, g), b)

    sky = compute_sky_mask(rgb)

    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    yn = yy / float(h - 1)
    xn = xx / float(w - 1)

    # --- 1. Smooth 2D perspective depth ramp (zero vertical streaks!) ---
    # y=0.14..0.38 -> far spires (~0.88..0.72)
    # y=0.38..0.68 -> mid ridges (~0.70..0.42)
    # y=0.68..1.00 -> valley floor & near foothills (~0.40..0.14)
    t_y = np.clip((yn - 0.14) / 0.86, 0.0, 1.0)
    base_d = 0.90 - 0.76 * np.power(t_y, 0.95)

    # --- 2. Atmospheric haze / dark-channel cue ---
    # Far granite spires have lifted blue shadows (higher dark channel + B-R);
    # nearer dark rock flanks & pine stands have deep shadows (low min_c).
    local_dark = box_filter(min_c, 12)
    local_blueness = box_filter(np.clip(b - r, -0.05, 0.35), 12)
    local_mean_lum = box_filter(lum, 12)
    local_var = np.maximum(box_filter(lum * lum, 12) - local_mean_lum * local_mean_lum, 0.0)
    local_contrast = np.sqrt(local_var)

    haze_cue = (
        0.55 * np.clip((local_dark - 0.12) / 0.38, 0.0, 1.0)
        + 0.30 * np.clip((local_blueness - 0.04) / 0.16, 0.0, 1.0)
        + 0.15 * np.clip(1.0 - local_contrast / 0.28, 0.0, 1.0)
    )
    # Apply haze cue only in the mountain/ridge zone (y = 0.14..0.72)
    mountain_band = np.clip((0.74 - yn) / 0.22, 0.0, 1.0) * np.clip((yn - 0.12) / 0.08, 0.0, 1.0)
    depth = base_d + (haze_cue - 0.45) * 0.17 * mountain_band

    # --- 3. Smooth anatomical depth sculpting matching Grand Crest (tianji_vista.jpg) ---
    # (a) Far background spires & central glacial pass -> push cleanly into 0.75..0.91
    far_fitz_roy = np.exp(-(((xn - 0.70) / 0.16) ** 2 + ((yn - 0.25) / 0.15) ** 2))
    far_needle = np.exp(-(((xn - 0.38) / 0.11) ** 2 + ((yn - 0.29) / 0.13) ** 2))
    far_pass = np.exp(-(((xn - 0.45) / 0.10) ** 2 + ((yn - 0.44) / 0.13) ** 2))
    depth += 0.11 * np.clip(far_fitz_roy + 0.90 * far_needle + 0.85 * far_pass, 0.0, 1.0)

    # (b) Mid-ground left snowy peak & dark flank (x=0.0..0.38, y=0.40..0.74) -> clearly nearer than far needle
    mid_left = np.exp(-(((xn - 0.20) / 0.20) ** 2 + ((yn - 0.57) / 0.16) ** 2))
    depth -= 0.12 * mid_left

    # (c) Mid-ground right rocky/snowy shoulder (x=0.54..0.96, y=0.44..0.64) -> mid plane
    mid_right = np.exp(-(((xn - 0.74) / 0.22) ** 2 + ((yn - 0.54) / 0.13) ** 2))
    depth -= 0.07 * mid_right

    # (d) Very near foreground snow shoulder in bottom-right (x=0.70..1.0, y=0.72..1.0)
    #     and foreground pine ridge along bottom edge (y=0.84..1.0) -> pull into 0.12..0.28
    fg_right = np.clip((xn - 0.66) / 0.24, 0.0, 1.0) * np.clip((yn - 0.70) / 0.24, 0.0, 1.0)
    fg_bottom = np.clip((yn - 0.84) / 0.16, 0.0, 1.0)
    depth -= 0.15 * fg_right + 0.08 * fg_bottom

    # Clamp terrain depth strictly to [30/255, 235/255]
    depth = np.clip(depth, 30.0 / 255.0, 235.0 / 255.0)

    # --- 4. Fill sky region with nearest skyline terrain depth before Guided Filtering ---
    # Prevents sky=1.0 from bleeding into peaks while keeping skyline edges clean.
    skyline_row = np.argmax(~sky, axis=0)
    filled = depth.copy()
    col_d = depth[skyline_row, np.arange(w)]
    filled[sky] = np.broadcast_to(col_d[None, :], (h, w))[sky]

    # --- 5. Two-stage Edge-Preserving Guided Filter ---
    # Snaps depth boundaries cleanly to internal ridge silhouettes, rock/snow edges,
    # turquoise lake shoreline, and foreground snow shoulder without noise.
    guide = np.clip(0.55 * lum + 0.45 * (b - 0.5 * r + 0.25), 0.0, 1.0)
    refined = guided_filter(guide, filled, r=14, eps=0.0025)
    refined = guided_filter(guide, refined, r=5, eps=0.0010)
    refined = np.clip(refined, 30.0 / 255.0, 235.0 / 255.0)

    # Restore razor-sharp sky = 255 (1.0) with ZERO halo bleed
    out = np.round(refined * 255.0).astype(np.uint8)
    out[sky] = 255
    return out


def main() -> None:
    if not SRC_PATH.exists():
        raise FileNotFoundError(f"Source vista not found: {SRC_PATH}")

    im = Image.open(SRC_PATH).convert("RGB")
    im_small = im.resize((OUT_W, OUT_H), Image.Resampling.LANCZOS)
    rgb = np.asarray(im_small, dtype=np.float32) / 255.0

    depth_u8 = build_depth_map(rgb)
    out_img = Image.fromarray(depth_u8, mode="L")

    quality = 90
    out_img.save(OUT_PATH, format="JPEG", quality=quality, optimize=True)
    size_kb = OUT_PATH.stat().st_size / 1024.0
    while size_kb > 118.0 and quality > 70:
        quality -= 4
        out_img.save(OUT_PATH, format="JPEG", quality=quality, optimize=True)
        size_kb = OUT_PATH.stat().st_size / 1024.0

    sky_pct = float(np.mean(depth_u8 >= 250)) * 100.0
    far_pct = float(np.mean((depth_u8 >= 185) & (depth_u8 <= 235))) * 100.0
    mid_pct = float(np.mean((depth_u8 >= 105) & (depth_u8 <= 175))) * 100.0
    near_pct = float(np.mean((depth_u8 >= 30) & (depth_u8 <= 95))) * 100.0
    print(f"Wrote {OUT_PATH} ({OUT_W}x{OUT_H}, {size_kb:.1f} KB, q={quality})")
    print(
        f"Depth distribution: sky(>=250)={sky_pct:.1f}%  "
        f"far(185..235)={far_pct:.1f}%  mid(105..175)={mid_pct:.1f}%  "
        f"near(30..95)={near_pct:.1f}%  min={int(depth_u8.min())} max={int(depth_u8.max())}"
    )


if __name__ == "__main__":
    main()
