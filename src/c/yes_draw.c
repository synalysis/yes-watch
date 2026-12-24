#include "yes_draw.h"

#include <math.h>
#include <stdio.h>
#include <string.h>

#include "yes_astro.h"
#include "yes_i18n.h"

#ifndef MIN
#define MIN(a,b) ((a) < (b) ? (a) : (b))
#endif

#ifndef MAX
#define MAX(a,b) ((a) > (b) ? (a) : (b))
#endif

// Reusable path for the 24h hand (tapered arrow)
static GPath *s_hand_path;
static GPoint s_hand_points[5];
static GPath *s_hand_half_path;
static GPoint s_hand_half_points[4];

// Cached static face (rings/wedge/moon) for large displays; hand/time drawn on top each minute.
static GBitmap *s_face_cache;
static bool s_face_cache_valid;
static int s_face_cache_min_dim;
static int s_face_cache_display_mode = -1;
static int s_face_cache_twilight_mode = -1;

// Scale a "baseline Basalt" pixel value (for 144x168 => face_r ~72) to current face radius.
static int16_t scale_px(int16_t base_px, int16_t face_r) {
  const int16_t BASE_R = 72;
  if (face_r <= 0) return base_px;
  int32_t v = (int32_t)base_px * (int32_t)face_r;
  v = (v + (BASE_R / 2)) / BASE_R; // round
  if (v < 1) v = 1;
  if (v > 32767) v = 32767;
  return (int16_t)v;
}

void yes_draw_init(void) {
  if (!s_hand_path) {
    const GPathInfo hand_info = {
      .num_points = (uint32_t)(sizeof(s_hand_points) / sizeof(s_hand_points[0])),
      .points = s_hand_points,
    };
    s_hand_path = gpath_create(&hand_info);
  }
  if (!s_hand_half_path) {
    const GPathInfo half_info = {
      .num_points = 4,
      .points = s_hand_half_points,
    };
    s_hand_half_path = gpath_create(&half_info);
  }
}

void yes_draw_deinit(void) {
  yes_draw_invalidate_face_cache();
  if (s_hand_path) {
    gpath_destroy(s_hand_path);
    s_hand_path = NULL;
  }
  if (s_hand_half_path) {
    gpath_destroy(s_hand_half_path);
    s_hand_half_path = NULL;
  }
}

void yes_draw_invalidate_face_cache(void) {
  if (s_face_cache) {
    gbitmap_destroy(s_face_cache);
    s_face_cache = NULL;
  }
  s_face_cache_valid = false;
  s_face_cache_min_dim = 0;
  s_face_cache_display_mode = -1;
  s_face_cache_twilight_mode = -1;
}

// Framebuffer capture returns live display memory; copy before release for persistent cache.
static GBitmap *copy_gbitmap(const GBitmap *src) {
  if (!src) return NULL;
  const GRect bounds = gbitmap_get_bounds(src);
  const GSize size = bounds.size;
  if (size.w <= 0 || size.h <= 0) return NULL;
  const GBitmapFormat fmt = gbitmap_get_format(src);
  GBitmap *copy = gbitmap_create_blank(size, fmt);
  if (!copy) return NULL;
  for (uint16_t y = 0; y < (uint16_t)size.h; y++) {
    const GBitmapDataRowInfo srow = gbitmap_get_data_row_info(src, y);
    const GBitmapDataRowInfo drow = gbitmap_get_data_row_info(copy, y);
    if (!srow.data || !drow.data) continue;

    // Row info points at column 0; circular rows are only valid in min_x..max_x.
    int16_t min_x = srow.min_x;
    int16_t max_x = srow.max_x;
    if (drow.min_x > min_x) min_x = drow.min_x;
    if (drow.max_x < max_x) max_x = drow.max_x;
    if (min_x < 0) min_x = 0;
    if (max_x < min_x) continue;

    const size_t nbytes = (size_t)(max_x - min_x + 1);
    memcpy(drow.data + min_x, srow.data + min_x, nbytes);
  }
  return copy;
}

static int32_t angle_from_local_minutes_24h(int minutes_since_midnight) {
  const int m = (minutes_since_midnight % 1440 + 1440) % 1440;
  const int delta = m - 720; // minutes from noon
  int32_t angle = (int32_t)lround((double)delta * (double)TRIG_MAX_ANGLE / 1440.0);
  angle %= TRIG_MAX_ANGLE;
  if (angle < 0) angle += TRIG_MAX_ANGLE;
  return angle;
}

static bool angle_in_sweep(int32_t a, int32_t start, int32_t end) {
  a %= TRIG_MAX_ANGLE; start %= TRIG_MAX_ANGLE; end %= TRIG_MAX_ANGLE;
  if (a < 0) a += TRIG_MAX_ANGLE;
  if (start < 0) start += TRIG_MAX_ANGLE;
  if (end < 0) end += TRIG_MAX_ANGLE;

  if (start == end) return true;
  if (start < end) return (a >= start && a <= end);
  return (a >= start || a <= end);
}

#if ENABLE_DEBUG_SCREEN
static void format_deg2_from_e6(char *out, size_t out_sz, int32_t e6) {
  int32_t v = e6;
  const char sign = (v < 0) ? '-' : '+';
  if (v < 0) v = -v;
  const int32_t whole = v / 1000000;
  const int32_t frac2 = (v % 1000000) / 10000; // 2 decimals
  snprintf(out, out_sz, "%c%ld.%02ld", sign, (long)whole, (long)frac2);
}
#endif

static void fill_radial_wedge(GContext *ctx, GRect bounds, uint16_t inset,
                              int32_t start_angle, int32_t end_angle, GColor color) {
  const GRect disk_rect = GRect(bounds.origin.x + inset,
                                bounds.origin.y + inset,
                                bounds.size.w - (inset * 2),
                                bounds.size.h - (inset * 2));
  const int16_t r = (int16_t)(MIN(disk_rect.size.w, disk_rect.size.h) / 2);
  if (r <= 0) return;
  if (start_angle == end_angle) return;

  int32_t s = start_angle % TRIG_MAX_ANGLE;
  int32_t e = end_angle % TRIG_MAX_ANGLE;
  if (s < 0) s += TRIG_MAX_ANGLE;
  if (e < 0) e += TRIG_MAX_ANGLE;

  graphics_context_set_fill_color(ctx, color);
  const uint16_t thickness = (uint16_t)r; // fill from outside all the way to center

  // Fill clockwise from start->end (our angle convention matches Pebble's: 0 at top, increasing clockwise).
  // Handle wrap across 0° explicitly.
  if (s < e) {
    graphics_fill_radial(ctx, disk_rect, GOvalScaleModeFitCircle, thickness, s, e);
  } else {
    graphics_fill_radial(ctx, disk_rect, GOvalScaleModeFitCircle, thickness, s, TRIG_MAX_ANGLE);
    graphics_fill_radial(ctx, disk_rect, GOvalScaleModeFitCircle, thickness, 0, e);
  }
}

// Dashed radial fan (spokes) between two angles — used for blue/golden hour bands.
// Draws alternating short radial ticks from outer rim inward, clipped to the solar disk.
static void draw_dashed_fan(GContext *ctx, GPoint center, int16_t r_outer, int16_t r_inner,
                            int32_t start_angle, int32_t end_angle, GColor color) {
  if (r_outer <= r_inner + 2) return;
  int32_t s = start_angle % TRIG_MAX_ANGLE;
  int32_t e = end_angle % TRIG_MAX_ANGLE;
  if (s < 0) s += TRIG_MAX_ANGLE;
  if (e < 0) e += TRIG_MAX_ANGLE;
  int32_t span = e - s;
  if (span < 0) span += TRIG_MAX_ANGLE;
  if (span <= 0) return;

  // ~1 spoke per ~2.5° of the 24h circle; clamp for short bands.
  int n = (int)(span / (TRIG_MAX_ANGLE / 144));
  if (n < 3) n = 3;
  if (n > 48) n = 48;

  graphics_context_set_stroke_color(ctx, color);
  graphics_context_set_stroke_width(ctx, 1);

  for (int i = 0; i <= n; i++) {
    // Dash pattern: draw every other spoke for a dashed look.
    if ((i & 1) != 0) continue;
    const int32_t a = (s + (int32_t)((int64_t)span * i / n)) % TRIG_MAX_ANGLE;
    const int16_t x0 = (int16_t)(center.x + (int32_t)sin_lookup(a) * r_inner / TRIG_MAX_RATIO);
    const int16_t y0 = (int16_t)(center.y - (int32_t)cos_lookup(a) * r_inner / TRIG_MAX_RATIO);
    const int16_t x1 = (int16_t)(center.x + (int32_t)sin_lookup(a) * r_outer / TRIG_MAX_RATIO);
    const int16_t y1 = (int16_t)(center.y - (int32_t)cos_lookup(a) * r_outer / TRIG_MAX_RATIO);
    graphics_draw_line(ctx, GPoint(x0, y0), GPoint(x1, y1));
  }
}

// Approximate blue/golden hour bands from sunrise/sunset (mid-latitude offsets).
// Blue ~35 min of civil twilight; golden ~50 min after rise / before set.
// mode: NONE (skip), LINED (dashed spokes from hub), FULL (filled wedges).
static void draw_twilight_bands(GContext *ctx, GRect bounds, uint16_t night_inset,
                                GPoint center, int16_t solar_r, int16_t hub_r,
                                int sunrise_min, int sunset_min, int twilight_mode) {
  if (twilight_mode == YES_TWILIGHT_MODE_NONE) return;
  if (solar_r < 12) return;
  const int BLUE_MIN = 35;
  const int GOLD_MIN = 50;
  const int16_t r_outer = solar_r;
  // Start at the hand hub so fans meet the pointer base.
  const int16_t r_inner = (hub_r > 0) ? hub_r : scale_px(6, solar_r);

#ifdef PBL_COLOR
  // Full wedges: bright palette. Lined spokes: darker (dark red / deep blue).
  const GColor col_blue_full = GColorVividCerulean;
  const GColor col_gold_full = GColorYellow;
  const GColor col_blue_lined = GColorVividCerulean;
  const GColor col_gold_lined = GColorDarkCandyAppleRed;
#else
  const GColor col_blue_full = GColorLightGray;
  const GColor col_gold_full = GColorWhite;
  const GColor col_blue_lined = GColorDarkGray;
  const GColor col_gold_lined = GColorDarkGray;
#endif

  const int bands_a0[4] = {
    (sunrise_min - BLUE_MIN + 1440) % 1440,
    sunrise_min % 1440,
    (sunset_min - GOLD_MIN + 1440) % 1440,
    sunset_min % 1440
  };
  const int bands_a1[4] = {
    sunrise_min % 1440,
    (sunrise_min + GOLD_MIN) % 1440,
    sunset_min % 1440,
    (sunset_min + BLUE_MIN) % 1440
  };
  const bool lined = (twilight_mode != YES_TWILIGHT_MODE_FULL);
  const GColor bands_col[4] = {
    lined ? col_blue_lined : col_blue_full,
    lined ? col_gold_lined : col_gold_full,
    lined ? col_gold_lined : col_gold_full,
    lined ? col_blue_lined : col_blue_full
  };

  for (int i = 0; i < 4; i++) {
    const int32_t a0 = angle_from_local_minutes_24h(bands_a0[i]);
    const int32_t a1 = angle_from_local_minutes_24h(bands_a1[i]);
    if (twilight_mode == YES_TWILIGHT_MODE_FULL) {
      fill_radial_wedge(ctx, bounds, night_inset, a0, a1, bands_col[i]);
    } else {
      draw_dashed_fan(ctx, center, r_outer, r_inner, a0, a1, bands_col[i]);
    }
  }
}

// Draw the moon ring "background" as a filled disk. The solar day disk (drawn later) will cut out
// the center, leaving a clean ring area with no seams.
static void draw_ring_base_disk(GContext *ctx, GRect bounds, uint16_t inset, uint16_t thickness, GColor color) {
  const GRect ring_rect = GRect(bounds.origin.x + inset,
                                bounds.origin.y + inset,
                                bounds.size.w - (inset * 2),
                                bounds.size.h - (inset * 2));
  const GPoint c = grect_center_point(&ring_rect);
  const int16_t r = (int16_t)(MIN(ring_rect.size.w, ring_rect.size.h) / 2);
  if (r <= 0 || thickness == 0) return;
  const int16_t r_out = (int16_t)(r + (int16_t)(thickness / 2));
  graphics_context_set_fill_color(ctx, color);
  graphics_fill_circle(ctx, c, r_out);
}

// Prefer Pebble's native arc primitive when available (fewer draw calls, smoother).
static void draw_ring_arc(GContext *ctx, GRect bounds, uint16_t inset, uint16_t thickness,
                          int32_t start_angle, int32_t end_angle, GColor color) {
  const GRect ring_rect = GRect(bounds.origin.x + inset,
                                bounds.origin.y + inset,
                                bounds.size.w - (inset * 2),
                                bounds.size.h - (inset * 2));
  if (thickness == 0) return;
  if (start_angle == end_angle) return;

  int32_t s = start_angle % TRIG_MAX_ANGLE;
  int32_t e = end_angle % TRIG_MAX_ANGLE;
  if (s < 0) s += TRIG_MAX_ANGLE;
  if (e < 0) e += TRIG_MAX_ANGLE;

  graphics_context_set_stroke_color(ctx, color);
  graphics_context_set_stroke_width(ctx, thickness);

  // Full circle
  if (s == e) {
    graphics_draw_arc(ctx, ring_rect, GOvalScaleModeFitCircle, 0, TRIG_MAX_ANGLE);
    return;
  }

  // Non-wrapping vs wrapping
  if (s < e) {
    graphics_draw_arc(ctx, ring_rect, GOvalScaleModeFitCircle, s, e);
  } else {
    graphics_draw_arc(ctx, ring_rect, GOvalScaleModeFitCircle, s, TRIG_MAX_ANGLE);
    graphics_draw_arc(ctx, ring_rect, GOvalScaleModeFitCircle, 0, e);
  }
}

static void draw_outer_scale(GContext *ctx, GRect bounds, uint16_t moon_inset, uint16_t moon_ring_thickness) {
  const GPoint c = grect_center_point(&bounds);
  const int min_dim = (int)MIN(bounds.size.w, bounds.size.h);
  const int16_t face_r = (int16_t)(min_dim / 2);

  const int16_t ring_outer_r = (int16_t)(face_r - (int16_t)moon_inset);
  const int16_t r_outer = (int16_t)(face_r - 1);

  const int16_t band_inner = (int16_t)(ring_outer_r + (int16_t)moon_ring_thickness + 1);
  const int16_t band_outer = r_outer;

  const int16_t label_h = scale_px(16, face_r);
  const int16_t r_label = (int16_t)(band_outer - scale_px(8, face_r));

  const int16_t long_len = scale_px(10, face_r);
  const int16_t short_len = scale_px(5, face_r);
  const int16_t r_short_start = band_inner;
  const int16_t r_short_end = (int16_t)MIN(band_outer, r_short_start + short_len);
  const int16_t r_long_start = band_inner;
  const int16_t r_long_end = (int16_t)MIN(band_outer, r_long_start + long_len);

  graphics_context_set_stroke_color(ctx, GColorWhite);
  graphics_context_set_stroke_width(ctx, 1);
  graphics_context_set_text_color(ctx, GColorWhite);
  const GFont font = (min_dim >= 200)
    ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
    : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);

  for (int i = 1; i < 48; i++) {
    const int m = i * 30;
    if ((m % 60) == 0) continue;
    if ((m % 120) == 0) continue;
    if (face_r > 90 && (i & 1)) continue;

    const int32_t a = angle_from_local_minutes_24h(m);
    const int16_t x1 = (int16_t)(c.x + (int32_t)sin_lookup(a) * r_short_start / TRIG_MAX_RATIO);
    const int16_t y1 = (int16_t)(c.y - (int32_t)cos_lookup(a) * r_short_start / TRIG_MAX_RATIO);
    const int16_t x2 = (int16_t)(c.x + (int32_t)sin_lookup(a) * r_short_end / TRIG_MAX_RATIO);
    const int16_t y2 = (int16_t)(c.y - (int32_t)cos_lookup(a) * r_short_end / TRIG_MAX_RATIO);
    graphics_draw_line(ctx, GPoint(x1, y1), GPoint(x2, y2));
  }

  for (int h = 0; h < 24; h++) {
    const int m = h * 60;
    const int32_t a = angle_from_local_minutes_24h(m);

    if ((h % 2) == 0) {
      int label = (h == 0) ? 24 : h;
      char buf[3];
      snprintf(buf, sizeof(buf), "%d", label);

      const int16_t x = (int16_t)(c.x + (int32_t)sin_lookup(a) * r_label / TRIG_MAX_RATIO);
      const int16_t y = (int16_t)(c.y - (int32_t)cos_lookup(a) * r_label / TRIG_MAX_RATIO);

      const GSize sz = graphics_text_layout_get_content_size(
        buf, font, GRect(0, 0, 60, label_h),
        GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter
      );
      const int16_t w = (int16_t)(sz.w + 4);

      int16_t rx = (int16_t)(x - w / 2);
      int16_t ry = (int16_t)(y - label_h / 2);
      if (rx < 0) rx = 0;
      if (ry < 0) ry = 0;
      if (rx + w > bounds.size.w) rx = (int16_t)(bounds.size.w - w);
      if (ry + label_h > bounds.size.h) ry = (int16_t)(bounds.size.h - label_h);
      const GRect r = GRect(rx, ry, w, label_h);
      graphics_draw_text(ctx, buf, font, r, GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
    } else {
      const int16_t x1 = (int16_t)(c.x + (int32_t)sin_lookup(a) * r_long_start / TRIG_MAX_RATIO);
      const int16_t y1 = (int16_t)(c.y - (int32_t)cos_lookup(a) * r_long_start / TRIG_MAX_RATIO);
      const int16_t x2 = (int16_t)(c.x + (int32_t)sin_lookup(a) * r_long_end / TRIG_MAX_RATIO);
      const int16_t y2 = (int16_t)(c.y - (int32_t)cos_lookup(a) * r_long_end / TRIG_MAX_RATIO);
      graphics_draw_line(ctx, GPoint(x1, y1), GPoint(x2, y2));
    }
  }
}

static double moon_phase_0_1(time_t now_utc) {
  const time_t ref = 947182440;
  const int64_t synodic_sec = 2551443;
  int64_t delta = (int64_t)now_utc - (int64_t)ref;
  int64_t m = delta % synodic_sec;
  if (m < 0) m += synodic_sec;
  return (double)m / (double)synodic_sec;
}

static int16_t isqrt16(int16_t n) {
  if (n <= 0) return 0;
  int16_t x = 0;
  while ((int32_t)(x + 1) * (int32_t)(x + 1) <= (int32_t)n) x++;
  return x;
}

// Orthographic spherical moon: terminator is an ellipse, not an equal-radius
// circle. k = cos(angle from full): 1 at full, 0 at quarter, -1 at new.
static int32_t moon_terminator_k_trig(double phase) {
  double a = fabs(phase - 0.5);
  if (a < 0) a = 0;
  if (a > 0.5) a = 0.5;
  const int32_t ang = (int32_t)lround(a * (double)TRIG_MAX_ANGLE);
  return cos_lookup(ang);
}

#ifndef PBL_ROUND
static int s_draw_min_dim;
#endif

static void draw_moon(GContext *ctx, GPoint center, int radius, double phase, GColor shadow_col) {
  const double eps = 0.015; // ~0.44 days
  if (phase < 0) phase = 0;
  if (phase > 1) phase = 1;
  if (radius <= 0) return;

  graphics_context_set_stroke_width(ctx, 1);

  if (phase < eps || phase > 1.0 - eps) {
    graphics_context_set_fill_color(ctx, shadow_col);
    graphics_fill_circle(ctx, center, radius);
    graphics_context_set_stroke_color(ctx, GColorWhite);
    graphics_draw_circle(ctx, center, radius);
    return;
  }

  if (fabs(phase - 0.5) < eps) {
    graphics_context_set_fill_color(ctx, GColorWhite);
    graphics_fill_circle(ctx, center, radius);
    graphics_context_set_stroke_color(ctx, GColorWhite);
    graphics_draw_circle(ctx, center, radius);
    return;
  }

  graphics_context_set_fill_color(ctx, GColorWhite);
  graphics_fill_circle(ctx, center, radius);

  const bool waxing = (phase < 0.5);
  const int32_t k_trig = moon_terminator_k_trig(phase);
  const int16_t r = (int16_t)radius;

  graphics_context_set_stroke_color(ctx, shadow_col);
  graphics_context_set_stroke_width(ctx, 1);

  for (int16_t yy = -r; yy <= r; yy++) {
    const int16_t x_disk = isqrt16((int16_t)(r * r - yy * yy));
    if (x_disk <= 0) continue;
    // x_term = ± k * x_disk. Dark is the left side when waxing (NH).
    const int32_t xt = ((int32_t)k_trig * (int32_t)x_disk) / TRIG_MAX_RATIO;
    int16_t x_term = waxing ? (int16_t)(-xt) : (int16_t)xt;
    int16_t x1;
    int16_t x2;
    if (waxing) {
      x1 = (int16_t)(-x_disk);
      x2 = x_term;
    } else {
      x1 = x_term;
      x2 = x_disk;
    }
    // 1px overlap so the terminator sits under the outline.
    if (waxing) x2 = (int16_t)(x2 + 1);
    else x1 = (int16_t)(x1 - 1);
    if (x1 < -x_disk) x1 = (int16_t)(-x_disk);
    if (x2 > x_disk) x2 = x_disk;
    if (x1 <= x2) {
      const GPoint p0 = GPoint((int16_t)(center.x + x1), (int16_t)(center.y + yy));
      const GPoint p1 = GPoint((int16_t)(center.x + x2), (int16_t)(center.y + yy));
      graphics_draw_line(ctx, p0, p1);
    }
  }

  graphics_context_set_stroke_width(ctx, 1);
  graphics_context_set_stroke_color(ctx, GColorWhite);
  graphics_draw_circle(ctx, center, radius);
}

#ifndef PBL_ROUND
static void draw_tide_icon(GContext *ctx, GPoint origin, int16_t w, int16_t h, GColor col) {
  // Ocean wave glyph: two stacked sine-like waves.
  if (w < 8) w = 8;
  if (h < 4) h = 4;
  graphics_context_set_stroke_color(ctx, col);
  graphics_context_set_stroke_width(ctx, 1);

  const int16_t amp = (int16_t)((h / 4) > 1 ? (h / 4) : 1);
  const int16_t y0 = (int16_t)(origin.y + h / 3);
  const int16_t y1 = (int16_t)(origin.y + (h * 2) / 3);

  // Sample a sine wave across width.
  const int samples = (w >= 18) ? 12 : 8;
  for (int wave = 0; wave < 2; wave++) {
    const int16_t y_base = (wave == 0) ? y0 : y1;
    GPoint prev = GPoint(origin.x, y_base);
    for (int i = 1; i <= samples; i++) {
      const int16_t x = (int16_t)(origin.x + (int32_t)w * i / samples);
      // One full sine period across the icon width.
      const int32_t a = (int32_t)((int64_t)TRIG_MAX_ANGLE * i / samples);
      const int16_t dy = (int16_t)((int32_t)sin_lookup(a) * amp / TRIG_MAX_RATIO);
      const GPoint cur = GPoint(x, (int16_t)(y_base - dy));
      graphics_draw_line(ctx, prev, cur);
      prev = cur;
    }
  }
}

static void draw_tide_clock(GContext *ctx, GRect bounds, int16_t face_r, int16_t corner_pad,
                            bool have_tide, int32_t tide_last_unix, int32_t tide_next_unix, bool tide_next_is_high,
                            int16_t tide_level_x10,
                            bool tide_level_is_ft,
                            int ui_update_interval_sec,
                            GColor color_base, GColor color_prog, GColor color_text) {
  if (!have_tide) return;
  if (tide_last_unix <= 0 || tide_next_unix <= 0) return;
  if (tide_next_unix <= tide_last_unix) return;

  const time_t now = time(NULL);
  const int32_t span = (int32_t)(tide_next_unix - tide_last_unix);
  int32_t t = (int32_t)(now - (time_t)tide_last_unix);
  if (t < 0) t = 0;
  if (t > span) t = span;

  const int16_t r_path = scale_px(10, face_r);
  const uint16_t stroke = (uint16_t)scale_px(2, face_r);
  const int16_t r_out = (int16_t)(r_path + (int16_t)(stroke / 2));
  const int16_t content_w = (int16_t)(2 * r_out);
  const int16_t icon_w = scale_px(12, face_r);
  const int16_t icon_h = scale_px(8, face_r);
  const int16_t gap = scale_px(3, face_r);
  // Fixed layout: [icon][gap][content box of width content_w] anchored to bottom-right.
  const int16_t right = (int16_t)(bounds.origin.x + bounds.size.w - corner_pad);
  const int16_t bottom = (int16_t)(bounds.origin.y + bounds.size.h - corner_pad);
  const int16_t content_x0 = (int16_t)(right - content_w);
  const int16_t content_y0 = (int16_t)(bottom - content_w);
  const int16_t icon_x0 = (int16_t)(content_x0 - gap - icon_w);
  const int16_t icon_y0 = (int16_t)(bottom - icon_h);
  draw_tide_icon(ctx, GPoint(icon_x0, icon_y0), icon_w, icon_h, color_text);

  const int16_t cx = (int16_t)(content_x0 + r_out);
  const int16_t cy = (int16_t)(content_y0 + r_out);
  const GRect rect = GRect(cx - r_path, cy - r_path, (int16_t)(2 * r_path), (int16_t)(2 * r_path));

  const int cycle_sec = (ui_update_interval_sec == 10 || ui_update_interval_sec == 30 || ui_update_interval_sec == 60)
    ? ui_update_interval_sec
    : 5;
  // Cycle views on the configured corner update cadence.
  // 0) progress ring, 1) minutes to next H/L, 2) current level + trend arrow.
  const int mode = (int)((now / cycle_sec) % 3);

  graphics_context_set_text_color(ctx, color_text);
  const GFont f_small = (MIN(bounds.size.w, bounds.size.h) >= 200)
    ? fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD)
    : fonts_get_system_font(FONT_KEY_GOTHIC_09);
  const char *label = tide_next_is_high ? "H" : "L";

  const bool rising = tide_next_is_high;

  if (mode == 0) {
    // Ring view: draw base ring + progress + label + trend arrow.
    graphics_context_set_stroke_width(ctx, stroke);
    graphics_context_set_stroke_color(ctx, color_base);
    graphics_draw_arc(ctx, rect, GOvalScaleModeFitCircle, 0, TRIG_MAX_ANGLE);

    // Label at top (small)
    graphics_draw_text(ctx, label, f_small,
                       GRect(cx - r_path, (int16_t)(cy - r_path), (int16_t)(2 * r_path), (int16_t)((r_path / 2) + 1)),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);

    // Progress arc
    const int32_t end = (int32_t)((int64_t)TRIG_MAX_ANGLE * (int64_t)t / (int64_t)span);
    if (end > 0) {
      graphics_context_set_stroke_color(ctx, color_prog);
      graphics_draw_arc(ctx, rect, GOvalScaleModeFitCircle, 0, end);
    }
    // Trend arrow (bottom). Keep it comfortably away from the H/L label above,
    // but still clear of the ring stroke.
    int16_t s = (int16_t)(r_path / 3);
    if (s < 3) s = 3;
    const int16_t ay = (int16_t)(cy + r_path - s - 3);
    const GPoint top = GPoint(cx, (int16_t)(ay - s));
    const GPoint bot = GPoint(cx, (int16_t)(ay + s));
    const GPoint left = GPoint((int16_t)(cx - s), ay);
    const GPoint right = GPoint((int16_t)(cx + s), ay);
    graphics_context_set_stroke_color(ctx, color_text);
    graphics_context_set_stroke_width(ctx, 1);
    if (rising) {
      graphics_draw_line(ctx, top, left);
      graphics_draw_line(ctx, top, right);
    } else {
      graphics_draw_line(ctx, bot, left);
      graphics_draw_line(ctx, bot, right);
    }
    return;
  }

  // Text-only views (no circle): show a tide icon at left and text at right, bottom-aligned.
  char buf[12];
  buf[0] = '\0';

  if (mode == 1) {
    // Option A: minutes to next extreme (include H/L for context).
    int32_t mins = (int32_t)((tide_next_unix - (int32_t)now + 30) / 60);
    if (mins < 0) mins = 0;
    if (mins > 999) mins = 999;
    const int32_t hh = mins / 60;
    const int32_t mm = mins % 60;
    // Two-line layout: label above time.
    char time_buf[8];
    snprintf(time_buf, sizeof(time_buf), "%ld:%02ld", (long)hh, (long)mm);

    const GFont f_lbl = (MIN(bounds.size.w, bounds.size.h) >= 200)
      ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
      : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
    const GFont f_time = (MIN(bounds.size.w, bounds.size.h) >= 200)
      ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
      : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);

    const int16_t block_w = (int16_t)(right - content_x0);
    const int16_t lbl_h = scale_px(12, face_r);
    const int16_t time_h = scale_px(14, face_r);
    const int16_t top_y = (int16_t)(bottom - (lbl_h + time_h));
    graphics_draw_text(ctx, label, f_lbl,
                       GRect(content_x0, top_y, block_w, lbl_h),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);
    graphics_draw_text(ctx, time_buf, f_time,
                       GRect(content_x0, (int16_t)(top_y + lbl_h - scale_px(1, face_r)), block_w, time_h),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);
    return;
  }

  // mode == 2: level view (two-line, with same "L/H" semantics as countdown)
  {
    int v = (int)tide_level_x10;
    const bool neg = (v < 0);
    if (v < 0) v = -v;
    const int ip = v / 10;
    const int fp = v % 10;
    const char *unit = tide_level_is_ft ? "ft" : "m";
    snprintf(buf, sizeof(buf), neg ? "-%d.%d%s" : "%d.%d%s", ip, fp, unit);

    const int16_t block_w = (int16_t)(right - content_x0);

    const GFont f_lbl = (MIN(bounds.size.w, bounds.size.h) >= 200)
      ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
      : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
    const GFont f_val = (MIN(bounds.size.w, bounds.size.h) >= 200)
      ? fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD)
      : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);

    // Bottom-align the value using actual rendered height (matches weather temp style).
    const GSize val_sz = graphics_text_layout_get_content_size(
      buf, f_val, GRect(0, 0, block_w, scale_px(24, face_r)),
      GTextOverflowModeTrailingEllipsis, GTextAlignmentRight
    );
    const int16_t val_h = (int16_t)val_sz.h;
    const int16_t val_y = (int16_t)(bottom - val_h);

    const GSize lbl_sz = graphics_text_layout_get_content_size(
      label, f_lbl, GRect(0, 0, block_w, scale_px(24, face_r)),
      GTextOverflowModeTrailingEllipsis, GTextAlignmentRight
    );
    const int16_t lbl_h = (int16_t)lbl_sz.h;
    const int16_t lbl_y = (int16_t)(val_y - lbl_h + scale_px(1, face_r));

    // Trend arrow (triangle) in the label line (left), and L/H on the right.
    int16_t s = (int16_t)(r_path / 4);
    if (s < 3) s = 3;
    const int16_t ax = (int16_t)(content_x0 + s + 1);
    const int16_t ay = (int16_t)(lbl_y + lbl_h / 2);
    const GPoint atop = GPoint(ax, (int16_t)(ay - s));
    const GPoint abot = GPoint(ax, (int16_t)(ay + s));
    const GPoint aleft = GPoint((int16_t)(ax - s), ay);
    const GPoint aright = GPoint((int16_t)(ax + s), ay);
    graphics_context_set_stroke_color(ctx, color_text);
    graphics_context_set_stroke_width(ctx, 1);
    if (rising) {
      graphics_draw_line(ctx, atop, aleft);
      graphics_draw_line(ctx, atop, aright);
    } else {
      graphics_draw_line(ctx, abot, aleft);
      graphics_draw_line(ctx, abot, aright);
    }

    graphics_draw_text(ctx, label, f_lbl,
                       GRect(content_x0, lbl_y, block_w, lbl_h),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);
    graphics_draw_text(ctx, buf, f_val,
                       GRect(content_x0, val_y, block_w, val_h),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);
    return;
  }
}

static void draw_battery_icon(GContext *ctx, GPoint center, int16_t s, uint8_t percent, GColor col) {
  if (s < 10) s = 10;
  graphics_context_set_stroke_color(ctx, col);
  graphics_context_set_fill_color(ctx, col);
  graphics_context_set_stroke_width(ctx, 1);

  const int16_t body_w = (int16_t)(s * 5 / 8);
  const int16_t body_h = (int16_t)(s * 3 / 8);
  if (body_w < 6 || body_h < 4) return;
  const int16_t term_w = (int16_t)((s / 7) > 1 ? (s / 7) : 1);
  const int16_t term_h = (int16_t)((body_h * 2 / 5) > 2 ? (body_h * 2 / 5) : 2);

  const int16_t total_w = (int16_t)(body_w + term_w);
  const int16_t body_x = (int16_t)(center.x - total_w / 2);
  const int16_t body_y = (int16_t)(center.y - body_h / 2);
  const GRect body = GRect(body_x, body_y, body_w, body_h);

  graphics_draw_round_rect(ctx, body, 1);
  graphics_fill_rect(ctx, GRect((int16_t)(body_x + body_w), (int16_t)(center.y - term_h / 2), term_w, term_h), 0, GCornerNone);

  if (percent > 0) {
    const int16_t pad = 1;
    const int16_t inner_w = (int16_t)(body.size.w - pad * 2);
    const int16_t inner_h = (int16_t)(body.size.h - pad * 2);
    const int16_t fill_w = (int16_t)((int32_t)inner_w * percent / 100);
    if (fill_w > 0 && inner_h > 0) {
      graphics_fill_rect(ctx, GRect((int16_t)(body.origin.x + pad), (int16_t)(body.origin.y + pad),
                                    fill_w, inner_h), 0, GCornerNone);
    }
  }
}

static void draw_steps_icon(GContext *ctx, GPoint center, int16_t s, GColor col) {
  // Two literal footprints: heel + sole + toes.
  // This reads better than abstract shapes at tiny sizes.
  if (s < 12) s = 12;
  graphics_context_set_fill_color(ctx, col);

  const int16_t heel_r = (int16_t)((s / 6) > 1 ? (s / 6) : 1);
  const int16_t toe_r = (int16_t)((s / 10) > 1 ? (s / 10) : 1);
  const int16_t sole_w = (int16_t)(s * 2 / 5);
  const int16_t sole_h = (int16_t)(s * 3 / 5);
  const uint16_t cr = (uint16_t)((sole_w / 2) > 1 ? (sole_w / 2) : 1);

  // Helper: draw one footprint
  const int16_t dx = (int16_t)(s / 5);
  const int16_t dy = (int16_t)(s / 8);

  for (int i = 0; i < 2; i++) {
    const int16_t sx = (i == 0) ? (int16_t)(-dx) : dx;
    const int16_t sy = (i == 0) ? dy : (int16_t)(-dy);
    const GPoint c0 = GPoint((int16_t)(center.x + sx), (int16_t)(center.y + sy));

    // Heel
    const GPoint heel = GPoint(c0.x, (int16_t)(c0.y + sole_h / 2 - heel_r));
    graphics_fill_circle(ctx, heel, (uint16_t)heel_r);

    // Sole (rounded rectangle)
    const GRect sole = GRect((int16_t)(c0.x - sole_w / 2),
                             (int16_t)(c0.y - sole_h / 2 + toe_r * 2),
                             sole_w, sole_h);
    graphics_fill_rect(ctx, sole, cr, GCornersAll);

    // Toes (3 circles near the top, slightly diagonal)
    const int16_t ty = (int16_t)(sole.origin.y + toe_r);
    const int16_t tx = sole.origin.x;
    graphics_fill_circle(ctx, GPoint((int16_t)(tx + toe_r * 2), ty), (uint16_t)toe_r);
    graphics_fill_circle(ctx, GPoint((int16_t)(tx + toe_r * 4), (int16_t)(ty + toe_r)), (uint16_t)toe_r);
    graphics_fill_circle(ctx, GPoint((int16_t)(tx + toe_r * 6), (int16_t)(ty + toe_r * 2)), (uint16_t)toe_r);
  }
}

static void draw_weather_icon(GContext *ctx, GPoint c, int16_t s, uint8_t code, bool is_day, GColor col) {
  (void)is_day;
  graphics_context_set_stroke_color(ctx, col);
  graphics_context_set_fill_color(ctx, col);
  graphics_context_set_stroke_width(ctx, 1);

  // Very small icon set based on WMO weather_code categories.
  // 0: clear, 1-3: partly cloudy, 45/48: fog, 51-67: drizzle/rain, 71-77: snow, 80-99: showers/thunder.
  if (code == 0) {
    graphics_draw_circle(ctx, c, (uint16_t)(s / 3));
    // Rays
    for (int i = 0; i < 8; i++) {
      const int32_t a = (int32_t)(i * (TRIG_MAX_ANGLE / 8));
      const int16_t r0 = (int16_t)(s / 2);
      const int16_t r1 = (int16_t)(s / 2 + s / 6);
      const GPoint p0 = GPoint((int16_t)(c.x + (int32_t)sin_lookup(a) * r0 / TRIG_MAX_RATIO),
                               (int16_t)(c.y - (int32_t)cos_lookup(a) * r0 / TRIG_MAX_RATIO));
      const GPoint p1 = GPoint((int16_t)(c.x + (int32_t)sin_lookup(a) * r1 / TRIG_MAX_RATIO),
                               (int16_t)(c.y - (int32_t)cos_lookup(a) * r1 / TRIG_MAX_RATIO));
      graphics_draw_line(ctx, p0, p1);
    }
    return;
  }

  // Cloud base
  const int16_t w = s;
  const int16_t h = (int16_t)(s * 2 / 3);
  const GRect r = GRect(c.x - w / 2, c.y - h / 2, w, h);
  graphics_draw_round_rect(ctx, r, (uint16_t)(h / 2));

  if (code <= 3) return; // partly cloudy: just cloud outline

  if (code == 45 || code == 48) {
    // Fog: 2 lines
    graphics_draw_line(ctx, GPoint(r.origin.x, (int16_t)(r.origin.y + h + 1)),
                       GPoint((int16_t)(r.origin.x + w), (int16_t)(r.origin.y + h + 1)));
    graphics_draw_line(ctx, GPoint(r.origin.x, (int16_t)(r.origin.y + h + 4)),
                       GPoint((int16_t)(r.origin.x + w), (int16_t)(r.origin.y + h + 4)));
    return;
  }

  // Rain / showers / thunder: draw 2-3 drops as short slanted lines.
  const int16_t y0 = (int16_t)(r.origin.y + h + 1);
  graphics_draw_line(ctx, GPoint((int16_t)(c.x - s / 4), y0), GPoint((int16_t)(c.x - s / 6), (int16_t)(y0 + s / 4)));
  graphics_draw_line(ctx, GPoint(c.x, y0), GPoint((int16_t)(c.x + s / 12), (int16_t)(y0 + s / 4)));
  graphics_draw_line(ctx, GPoint((int16_t)(c.x + s / 4), y0), GPoint((int16_t)(c.x + s / 3), (int16_t)(y0 + s / 4)));
}

static int16_t weather_icon_extra_bottom(uint8_t code, int16_t s) {
  // Our drawn weather icon can extend below its nominal (s/2) bounding box due to rain/fog lines.
  if (code == 0) return 0;
  if (code <= 3) return 0;
  if (code == 45 || code == 48) {
    const int16_t extra = (int16_t)(4 - (s / 6));
    return (extra > 0) ? extra : 0;
  }
  return (int16_t)((s / 12) + 1);
}
#endif // !PBL_ROUND

#ifndef PBL_ROUND
typedef struct {
  GContext *ctx;
  GRect bounds;
  int16_t face_r;
  int16_t corner_pad;
  GColor color_txt;
  GColor color_base;
  GColor color_prog;

  // Shared state needed by corner complications
  bool have_tide;
  int32_t tide_last_unix;
  int32_t tide_next_unix;
  bool tide_next_is_high;
  int16_t tide_level_x10;
  bool tide_level_is_ft;

  bool alt_valid;
  int32_t alt_m;
  bool alt_is_ft;

  bool have_weather;
  int16_t weather_temp_c10;
  uint8_t weather_code;
  bool weather_is_day;
  bool weather_is_f;
  int16_t weather_wind_spd_x10;
  int16_t weather_wind_dir_deg;
  int16_t weather_precip_x10;
  bool weather_precip_is_pct;
  int16_t weather_uv_x10;
  int16_t weather_pressure_hpa_x10;

  bool battery_alert;
  uint8_t battery_percent;

  bool have_phase;
  int32_t moon_phase_e6;

  const GeoLoc *loc;
  const SunTimes *sun_times;
  const MoonTimes *moon_times;

  int min_dim;
  int ui_update_interval_sec;
  int display_mode;
  int corner_id; // 0 TL, 1 TR, 2 BL, 3 BR
  const YesCornerState *corners;
} CornerCtx;

static void draw_top_right_date(const CornerCtx *c, bool date_only) {
  const int16_t pad = c->corner_pad;
  const int16_t h = (c->min_dim >= 200) ? scale_px(24, c->face_r) : scale_px(20, c->face_r);
  const GFont f_date = (c->min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
                                          : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  const GFont f_detail = (c->min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
                                            : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  char date_buf[16];
  char year_buf[8];
  char weekday_buf[3];
  date_buf[0] = '\0';
  year_buf[0] = '\0';
  weekday_buf[0] = '\0';

  struct tm tm_loc;
  if (yes_local_tm_now(c->loc, &tm_loc, NULL)) {
    strftime(date_buf, sizeof(date_buf), "%b %e", &tm_loc);
    strftime(year_buf, sizeof(year_buf), "%Y", &tm_loc);
    if (tm_loc.tm_wday >= 0 && tm_loc.tm_wday < 7) {
      strcpy(weekday_buf, yes_i18n_weekday_short(tm_loc.tm_wday));
    }
  } else {
    strcpy(date_buf, "--");
  }

  const int cycle_sec = (c->ui_update_interval_sec == 10 || c->ui_update_interval_sec == 30 || c->ui_update_interval_sec == 60)
    ? c->ui_update_interval_sec
    : 5;
  const bool show_weekday = !date_only && weekday_buf[0] && (((time(NULL) / cycle_sec) % 2) != 0);
  const char *detail = date_only ? NULL : (show_weekday ? weekday_buf : year_buf);

  const int16_t detail_h = (c->min_dim >= 200) ? scale_px(20, c->face_r) : scale_px(18, c->face_r);
  const int16_t max_w = (int16_t)(c->bounds.size.w / 2 - pad);
  const GSize date_sz = graphics_text_layout_get_content_size(
    date_buf, f_date, GRect(0, 0, max_w, h),
    GTextOverflowModeTrailingEllipsis, GTextAlignmentRight
  );
  const GSize year_sz = graphics_text_layout_get_content_size(
    year_buf, f_detail, GRect(0, 0, max_w, detail_h),
    GTextOverflowModeTrailingEllipsis, GTextAlignmentRight
  );
  const GSize weekday_sz = graphics_text_layout_get_content_size(
    weekday_buf, f_detail, GRect(0, 0, max_w, detail_h),
    GTextOverflowModeTrailingEllipsis, GTextAlignmentRight
  );
  const int16_t pad_px = scale_px(2, c->face_r);
  // Size the opaque backing to the glyph box, not the taller layout cell, so the
  // inner corner does not stamp a rectangle into the moon ring.
  int16_t date_w = (int16_t)date_sz.w;
  int16_t date_h = (int16_t)date_sz.h;
  if (date_h > h) date_h = h;
  // Pebble Gothic cells include extra descent; trim it off the fill.
  const int16_t descent_trim = scale_px(4, c->face_r);
  if (date_h > descent_trim + 8) date_h = (int16_t)(date_h - descent_trim);
  int16_t detail_w = (int16_t)(MAX(year_sz.w, weekday_sz.w) + pad_px);
  if (date_w > max_w) date_w = max_w;
  if (detail_w > max_w) detail_w = max_w;
  const int16_t detail_nudge_down = scale_px(3, c->face_r);
  const int16_t detail_nudge_right = scale_px(2, c->face_r);
  const int16_t right = (int16_t)(c->bounds.size.w - pad);
  const int16_t detail_right = (int16_t)(right + detail_nudge_right);
  const int16_t date_x = (int16_t)(right - date_w);
  const int16_t detail_x = (int16_t)(detail_right - detail_w);
  // Sit just below the date glyph box so year/weekday do not collide with month/day.
  const int16_t detail_y = (int16_t)(pad + date_h + detail_nudge_down);

  graphics_context_set_fill_color(c->ctx, GColorBlack);
  if (!date_only) {
    graphics_fill_rect(c->ctx, GRect(date_x, pad, date_w, date_h), 0, GCornerNone);
    if (detail && detail[0]) {
      graphics_fill_rect(c->ctx, GRect(detail_x, detail_y, detail_w, detail_h), 0, GCornerNone);
    }
  }

  graphics_context_set_text_color(c->ctx, c->color_txt);
  graphics_draw_text(c->ctx, date_buf, f_date,
                     GRect(date_x, pad, date_w, h),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);
  if (detail && detail[0]) {
    graphics_draw_text(c->ctx, detail, f_detail,
                       GRect(detail_x, detail_y, detail_w, detail_h),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);
  }
}

// --- Bottom-right complication implementations (tide absent) ---
static bool br_avail_alt(const CornerCtx *c) { return c->alt_valid; }
static bool br_avail_sun(const CornerCtx *c) { return c->sun_times && c->sun_times->valid; }
static bool br_avail_moon(const CornerCtx *c) { return c->moon_times && c->moon_times->valid; }
static bool br_avail_age(const CornerCtx *c) { return c->have_phase; }

static int br_compute_now_min(const CornerCtx *c) {
  int now_min = -1;
  struct tm tm_loc;
  if (yes_local_tm_now(c->loc, &tm_loc, &now_min)) return now_min;
  return -1;
}

static bool minute_in_circular_interval(int minute, int start, int end) {
  minute = (minute % 1440 + 1440) % 1440;
  start = (start % 1440 + 1440) % 1440;
  end = (end % 1440 + 1440) % 1440;
  if (start == end) return true;
  if (start < end) return minute >= start && minute < end;
  return minute >= start || minute < end;
}

static int minutes_until_circular(int from_minute, int to_minute) {
  from_minute = (from_minute % 1440 + 1440) % 1440;
  to_minute = (to_minute % 1440 + 1440) % 1440;
  return (to_minute - from_minute + 1440) % 1440;
}

static void br_draw_alt(const CornerCtx *c) {
  const int16_t pad = c->corner_pad;
  const int16_t right = (int16_t)(c->bounds.origin.x + c->bounds.size.w - pad);
  const int16_t bottom = (int16_t)(c->bounds.origin.y + c->bounds.size.h - pad);
  const int16_t icon_w = scale_px(12, c->face_r);
  const int16_t icon_h = scale_px(10, c->face_r);
  const int16_t gap = scale_px(3, c->face_r);
  const int16_t icon_x0 = (int16_t)(right - icon_w - gap - scale_px(36, c->face_r));
  const int16_t icon_y0 = (int16_t)(bottom - icon_h);
  graphics_context_set_stroke_color(c->ctx, c->color_txt);
  graphics_context_set_stroke_width(c->ctx, 1);
  const GPoint a = GPoint(icon_x0, (int16_t)(icon_y0 + icon_h));
  const GPoint b = GPoint((int16_t)(icon_x0 + icon_w / 2), icon_y0);
  const GPoint c2 = GPoint((int16_t)(icon_x0 + icon_w), (int16_t)(icon_y0 + icon_h));
  graphics_draw_line(c->ctx, a, b);
  graphics_draw_line(c->ctx, b, c2);
  const GPoint a2 = GPoint((int16_t)(icon_x0 + icon_w / 3), (int16_t)(icon_y0 + icon_h));
  const GPoint b2 = GPoint((int16_t)(icon_x0 + (icon_w * 2) / 3), (int16_t)(icon_y0 + icon_h / 3));
  const GPoint c3 = GPoint((int16_t)(icon_x0 + icon_w), (int16_t)(icon_y0 + icon_h));
  graphics_draw_line(c->ctx, a2, b2);
  graphics_draw_line(c->ctx, b2, c3);

  const GFont f = (c->min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
                                      : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  int32_t v = c->alt_m;
  const bool neg = (v < 0);
  if (v < 0) v = -v;
  int32_t disp = v;
  const char *unit = "m";
  if (c->alt_is_ft) {
    disp = (int32_t)((v * 3281 + 500) / 1000);
    unit = "ft";
  }
  static char abuf[16];
  snprintf(abuf, sizeof(abuf), "%s%ld%s", (neg ? "-" : ""), (long)disp, unit);

  const int16_t text_x = (int16_t)(icon_x0 + icon_w + gap);
  const int16_t text_w = (int16_t)(right - text_x);
  const GSize tsz = graphics_text_layout_get_content_size(
    abuf, f, GRect(0, 0, text_w, scale_px(24, c->face_r)),
    GTextOverflowModeTrailingEllipsis, GTextAlignmentRight
  );
  const int16_t th = (int16_t)tsz.h;
  const int16_t ty = (int16_t)(bottom - th);
  graphics_context_set_text_color(c->ctx, c->color_txt);
  graphics_draw_text(c->ctx, abuf, f,
                     GRect(text_x, ty, text_w, th),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);
}

static void br_draw_corner_single_line(const CornerCtx *c, const char *text) {
  const int16_t pad = c->corner_pad;
  const int16_t right = (int16_t)(c->bounds.origin.x + c->bounds.size.w - pad);
  const int16_t bottom = (int16_t)(c->bounds.origin.y + c->bounds.size.h - pad);
  const int16_t w = (int16_t)(c->bounds.size.w / 2);
  const int16_t x0 = (int16_t)(right - w);
  const GFont f = (c->min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
                                      : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  const GSize tsz = graphics_text_layout_get_content_size(
    text, f, GRect(0, 0, w, scale_px(24, c->face_r)),
    GTextOverflowModeTrailingEllipsis, GTextAlignmentRight
  );
  const int16_t th = (int16_t)tsz.h;
  const int16_t ty = (int16_t)(bottom - th);
  graphics_context_set_text_color(c->ctx, c->color_txt);
  graphics_draw_text(c->ctx, text, f,
                     GRect(x0, ty, w, th),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);
}

static void br_draw_corner_countdown(const CornerCtx *c, const char *label, const char *time_line) {
  const int16_t pad = c->corner_pad;
  const int16_t right = (int16_t)(c->bounds.origin.x + c->bounds.size.w - pad);
  const int16_t bottom = (int16_t)(c->bounds.origin.y + c->bounds.size.h - pad);
  const int16_t w = (int16_t)(c->bounds.size.w / 2);
  const int16_t x0 = (int16_t)(right - w);
  const GFont f_lbl = (c->min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
                                          : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  const GFont f_time = f_lbl;
  const int16_t lbl_h = scale_px(12, c->face_r);
  const int16_t time_h = scale_px(14, c->face_r);
  const int16_t label_lift = scale_px(2, c->face_r);
  const int16_t top_y = (int16_t)(bottom - (lbl_h + time_h));
  const int16_t label_y = (int16_t)(top_y - label_lift);

  graphics_context_set_text_color(c->ctx, c->color_txt);
  graphics_draw_text(c->ctx, label, f_lbl,
                     GRect(x0, label_y, w, lbl_h),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);
  graphics_draw_text(c->ctx, time_line, f_time,
                     GRect(x0, (int16_t)(top_y + lbl_h - scale_px(1, c->face_r)), w, time_h),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);
}

static void br_draw_sun_cd(const CornerCtx *c) {
  const int now_min = br_compute_now_min(c);

  if (c->sun_times->always_day) {
    br_draw_corner_single_line(c, yes_i18n_text(YES_TEXT_SUN_DAY));
    return;
  }
  if (c->sun_times->always_night) {
    br_draw_corner_single_line(c, yes_i18n_text(YES_TEXT_SUN_NIGHT));
    return;
  }
  if (now_min < 0) return;

  const int sr = c->sun_times->sunrise_min;
  const int ss = c->sun_times->sunset_min;
  const bool is_day = minute_in_circular_interval(now_min, sr, ss);
  const char *lab = is_day ? "SS" : "SR";
  const int dmin = minutes_until_circular(now_min, is_day ? ss : sr);
  const int hh = dmin / 60;
  const int mm = dmin % 60;
  static char time_buf[16];
  snprintf(time_buf, sizeof(time_buf), "%s %d:%02d", yes_i18n_text(YES_TEXT_IN), hh, mm);
  br_draw_corner_countdown(c, lab, time_buf);
}

static void br_draw_moon_cd(const CornerCtx *c) {
  const int now_min = br_compute_now_min(c);

  if (c->moon_times->always_up) {
    br_draw_corner_single_line(c, yes_i18n_text(YES_TEXT_MOON_UP));
    return;
  }
  if (c->moon_times->always_down) {
    br_draw_corner_single_line(c, yes_i18n_text(YES_TEXT_MOON_DOWN));
    return;
  }
  if (now_min < 0) return;

  const int mr = c->moon_times->moonrise_min;
  const int ms = c->moon_times->moonset_min;
  int d_mr = (mr >= now_min) ? (mr - now_min) : ((1440 - now_min) + mr);
  int d_ms = (ms >= now_min) ? (ms - now_min) : ((1440 - now_min) + ms);
  const bool next_is_mr = (d_mr <= d_ms);
  const int dmin = next_is_mr ? d_mr : d_ms;
  const int hh = dmin / 60;
  const int mm = dmin % 60;
  static char time_buf[16];
  snprintf(time_buf, sizeof(time_buf), "%s %d:%02d", yes_i18n_text(YES_TEXT_IN), hh, mm);
  br_draw_corner_countdown(c, next_is_mr ? "MR" : "MS", time_buf);
}

static void br_draw_moon_age(const CornerCtx *c) {
  const int16_t pad = c->corner_pad;
  const int16_t right = (int16_t)(c->bounds.origin.x + c->bounds.size.w - pad);
  const int16_t bottom = (int16_t)(c->bounds.origin.y + c->bounds.size.h - pad);
  const int16_t w = (int16_t)(c->bounds.size.w / 2);
  const int16_t x0 = (int16_t)(right - w);
  const GFont f = (c->min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
                                      : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  const GFont f_small = (c->min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD)
                                            : fonts_get_system_font(FONT_KEY_GOTHIC_09);
  const int32_t days_x10000 = (int32_t)(((int64_t)c->moon_phase_e6 * 295306LL + 500000LL) / 1000000LL);
  const int32_t days_x10 = (days_x10000 + 500) / 1000;
  const int d = (int)(days_x10 / 10);
  const int frac = (int)(days_x10 % 10);
  static char buf[24];
  snprintf(buf, sizeof(buf), "%s %d.%dd", yes_i18n_text(YES_TEXT_AGE), d, frac);

  const GSize tsz = graphics_text_layout_get_content_size(
    buf, f, GRect(0, 0, w, scale_px(24, c->face_r)),
    GTextOverflowModeTrailingEllipsis, GTextAlignmentRight
  );
  const int16_t th = (int16_t)tsz.h;
  const int16_t ty = (int16_t)(bottom - th);
  graphics_context_set_text_color(c->ctx, c->color_txt);
  graphics_draw_text(c->ctx, buf, f,
                     GRect(x0, ty, w, th),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);

  // Clarify what "Age" refers to (moon phase age).
  const char *title = yes_i18n_text(YES_TEXT_MOON);
  const GSize tsz2 = graphics_text_layout_get_content_size(
    title, f_small, GRect(0, 0, w, scale_px(16, c->face_r)),
    GTextOverflowModeTrailingEllipsis, GTextAlignmentRight
  );
  const int16_t th2 = (int16_t)tsz2.h;
  const int16_t gap = scale_px(1, c->face_r);
  int16_t ty2 = (int16_t)(ty - gap - th2);
  if (ty2 < 0) ty2 = 0;
  graphics_draw_text(c->ctx, title, f_small,
                     GRect(x0, ty2, w, th2),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);
}

static bool br_avail_tide(const CornerCtx *c) { return c->have_tide; }
static void br_draw_tide(const CornerCtx *c) {
  draw_tide_clock(c->ctx, c->bounds, c->face_r, c->corner_pad,
                  c->have_tide, c->tide_last_unix, c->tide_next_unix, c->tide_next_is_high,
                  c->tide_level_x10, c->tide_level_is_ft, c->ui_update_interval_sec,
                  c->color_base, c->color_prog, c->color_txt);
}

static bool tl_avail_bt(const CornerCtx *c) { (void)c; return !bluetooth_connection_service_peek(); }
static void tl_draw_bt(const CornerCtx *c) {
  const int16_t pad = c->corner_pad;
  const int16_t h = (c->min_dim >= 200) ? scale_px(24, c->face_r) : scale_px(20, c->face_r);
  const GFont f = (c->min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
                                      : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  graphics_context_set_text_color(c->ctx, c->color_txt);
  graphics_draw_text(c->ctx, "BT", f,
                     GRect(pad, pad, c->bounds.size.w / 2, h),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
}

static bool tl_steps_health_usable(void) {
#ifndef PBL_ROUND
  // Health queries can stall the UI on Pebble Time 2; steps are optional.
  if (s_draw_min_dim >= 200) return false;
#endif
  static int8_t s_health_steps_state = 0; // 0 unknown, 1 available, -1 unavailable
  static time_t s_health_checked_at = 0;
  const time_t now = time(NULL);

  if (s_health_steps_state == -1 && (now - s_health_checked_at) < 300) {
    return false;
  }
  if (s_health_steps_state != 1 &&
      (s_health_checked_at == 0 || (now - s_health_checked_at) >= 60)) {
    const time_t t0 = time_start_of_today();
    const HealthServiceAccessibilityMask m =
      health_service_metric_accessible(HealthMetricStepCount, t0, now);
    s_health_checked_at = now;
    if ((m & HealthServiceAccessibilityMaskAvailable) != 0) {
      s_health_steps_state = 1;
    } else if ((m & (HealthServiceAccessibilityMaskNotSupported |
                     HealthServiceAccessibilityMaskNoPermission)) != 0) {
      s_health_steps_state = -1;
    } else {
      s_health_steps_state = 0;
    }
  }
  return s_health_steps_state == 1;
}

static int tl_steps_count_cached(void) {
  // Health calls can be surprisingly expensive on some platforms; cache at most once per minute.
  static int s_steps_cached = -1;
  static time_t s_steps_cached_at = 0;
  const time_t now = time(NULL);
  if (!tl_steps_health_usable()) return -1;
  if (s_steps_cached_at == 0 || (now - s_steps_cached_at) >= 60) {
    const int steps = (int)health_service_sum_today(HealthMetricStepCount);
    s_steps_cached = (steps > 0) ? steps : -1;
    s_steps_cached_at = now;
  }
  return s_steps_cached;
}

static bool tl_have_steps(void) {
  return tl_steps_count_cached() > 0;
}

static bool tl_avail_batt(const CornerCtx *c) {
  if (!bluetooth_connection_service_peek()) return false;
  if (c->battery_alert) return true;
  return !tl_have_steps();
}

static bool tl_avail_steps(const CornerCtx *c) {
  return bluetooth_connection_service_peek() && tl_have_steps();
}

static void tl_draw_batt(const CornerCtx *c) {
  const int16_t pad = c->corner_pad;
  const int16_t h = (c->min_dim >= 200) ? scale_px(24, c->face_r) : scale_px(20, c->face_r);
  const GFont f = (c->min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
                                      : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  char buf[16];
  snprintf(buf, sizeof(buf), "%d%%", (int)c->battery_percent);
  graphics_context_set_text_color(c->ctx, c->color_txt);
  const int16_t icon_s = scale_px(14, c->face_r);
  draw_battery_icon(c->ctx, GPoint((int16_t)(pad + icon_s / 2), (int16_t)(pad + h / 2)),
                    icon_s, c->battery_percent, c->color_txt);
  graphics_draw_text(c->ctx, buf, f,
                     GRect((int16_t)(pad + scale_px(15, c->face_r)), pad, c->bounds.size.w / 2, h),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
}

static void tl_draw_steps(const CornerCtx *c) {
  const int16_t pad = c->corner_pad;
  const int16_t h = (c->min_dim >= 200) ? scale_px(24, c->face_r) : scale_px(20, c->face_r);
  const GFont f = (c->min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
                                      : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  const int steps = tl_steps_count_cached();
  char buf[16];
  if (steps >= 10000) {
    snprintf(buf, sizeof(buf), "%dk", steps / 1000);
  } else {
    snprintf(buf, sizeof(buf), "%d", steps);
  }
  graphics_context_set_text_color(c->ctx, c->color_txt);
  const int16_t icon_s = scale_px(14, c->face_r);
  draw_steps_icon(c->ctx, GPoint((int16_t)(pad + icon_s / 2), (int16_t)(pad + h / 2)), icon_s, c->color_txt);
  graphics_draw_text(c->ctx, buf, f,
                     GRect((int16_t)(pad + scale_px(15, c->face_r)), pad, c->bounds.size.w / 2, h),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
}

// --- Weather slot (bottom-left) ---
static bool wx_avail_temp(const CornerCtx *c) { return c->have_weather; }
static bool wx_avail_wind(const CornerCtx *c) { return c->have_weather && c->weather_wind_spd_x10 != 0; }
static bool wx_avail_precip(const CornerCtx *c) { return c->have_weather && c->weather_precip_x10 != 0; }
static bool wx_avail_uv(const CornerCtx *c) { return c->have_weather && c->weather_uv_x10 > 0; }
static bool wx_avail_p(const CornerCtx *c) { return c->have_weather && c->weather_pressure_hpa_x10 != 0; }

static void wx_draw_common(const CornerCtx *c, const char *text, GFont f_use) {
  const int16_t pad = c->corner_pad;
  const int16_t icon_s = scale_px(16, c->face_r);
  const int16_t corner_bottom = (int16_t)(c->bounds.size.h - c->corner_pad);
  const int16_t extra = weather_icon_extra_bottom(c->weather_code, icon_s);

  const int16_t h = (c->min_dim >= 200) ? scale_px(24, c->face_r) : scale_px(20, c->face_r);
  const int16_t text_w = (int16_t)(c->bounds.size.w / 2 - pad);
  const GSize text_sz = graphics_text_layout_get_content_size(
    text, f_use, GRect(0, 0, text_w, h),
    GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft
  );
  int16_t text_h = (int16_t)text_sz.h;
  if (text_h < 1) text_h = h;
  int16_t text_top = (int16_t)(corner_bottom - text_h);
  if (text_top < 0) text_top = 0;

  const int16_t gap = scale_px(2, c->face_r);
  const int16_t cy = (int16_t)(text_top - gap - extra - (icon_s / 2));
  const GPoint ic = GPoint((int16_t)(pad + icon_s / 2), cy);
  draw_weather_icon(c->ctx, ic, icon_s, c->weather_code, c->weather_is_day, c->color_txt);

  graphics_context_set_text_color(c->ctx, c->color_txt);
  graphics_draw_text(c->ctx, text, f_use,
                     GRect(pad, text_top, text_w, text_h),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
}

static void wx_draw_temp(const CornerCtx *c) {
  const GFont f = (c->min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
                                      : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  int t_disp = (int)c->weather_temp_c10;
  if (c->weather_is_f) {
    const int32_t num = (int32_t)t_disp * 9;
    const int32_t div = (num >= 0) ? ((num + 2) / 5) : ((num - 2) / 5);
    t_disp = (int)(div + 320);
  }
  const int t_abs = t_disp < 0 ? -t_disp : t_disp;
  const int t_int = t_abs / 10;
  char buf[16];
  snprintf(buf, sizeof(buf), "%s%d\u00B0", (t_disp < 0 ? "-" : ""), t_int);
  wx_draw_common(c, buf, f);
}

static void wx_draw_wind(const CornerCtx *c) {
  const GFont f = (c->min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
                                      : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  const int spd_x10 = (int)c->weather_wind_spd_x10;
  const int spd_abs = (spd_x10 < 0) ? -spd_x10 : spd_x10;
  const int spd_int = (spd_abs + 5) / 10;
  const int dir = (int)c->weather_wind_dir_deg;
  const int idx = (int)(((dir % 360) + 22) / 45) & 7;
  char buf[16];
  snprintf(buf, sizeof(buf), "%s %d%s", yes_i18n_compass(idx), spd_int, c->weather_is_f ? "mph" : "km/h");
  wx_draw_common(c, buf, f);
}

static void wx_draw_precip(const CornerCtx *c) {
  const GFont f = (c->min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
                                      : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  const int pr_x10 = (int)c->weather_precip_x10;
  const int pr_abs = (pr_x10 < 0) ? -pr_x10 : pr_x10;
  const int pr_int = pr_abs / 10;
  const int pr_frac = pr_abs % 10;
  char buf[16];
  if (c->weather_precip_is_pct) {
    snprintf(buf, sizeof(buf), "%d%%", pr_int);
  } else {
    snprintf(buf, sizeof(buf), "%s%d.%d%s", (pr_x10 < 0 ? "-" : ""), pr_int, pr_frac, c->weather_is_f ? "in" : "mm");
  }
  wx_draw_common(c, buf, f);
}

static void wx_draw_uv(const CornerCtx *c) {
  const GFont f_small = (c->min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD)
                                            : fonts_get_system_font(FONT_KEY_GOTHIC_09);
  const int uv_i = ((int)c->weather_uv_x10 + 5) / 10;
  char buf[16];
  snprintf(buf, sizeof(buf), "UV %d", uv_i);
  wx_draw_common(c, buf, f_small);
}

static void wx_draw_pressure(const CornerCtx *c) {
  const GFont f = (c->min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
                                      : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  const int p_i = ((int)c->weather_pressure_hpa_x10 + 5) / 10;
  char buf[16];
  snprintf(buf, sizeof(buf), "%dhPa", p_i);
  wx_draw_common(c, buf, f);
}
#endif

static void draw_hand_and_time(GContext *ctx, const GRect bounds, const GPoint c,
                               int16_t face_r, int min_dim, uint16_t moon_inset,
                               uint16_t moon_up_thickness, uint16_t solar_inset,
                               bool top_is_night, int display_mode, bool minimal,
                               const GeoLoc *loc) {
  struct tm tm_loc;
  int minutes = 0;
  if (!yes_local_tm_now(loc, &tm_loc, &minutes)) minutes = 0;

  const int32_t hand_angle = angle_from_local_minutes_24h(minutes);
  const int16_t solar_r = (int16_t)(face_r - (int16_t)solar_inset - scale_px(2, face_r));
  const int16_t hand_margin = minimal ? scale_px(12, face_r) : scale_px(18, face_r);
  const int16_t hand_len = (int16_t)MIN(solar_r, (int16_t)(face_r - hand_margin));

  if (s_hand_path && hand_len > 16) {
    const int32_t ux = sin_lookup(hand_angle);
    const int32_t uy = -cos_lookup(hand_angle);
    const int32_t px = cos_lookup(hand_angle);
    const int32_t py = sin_lookup(hand_angle);

    const int16_t base_r = scale_px(4, face_r);
    const int16_t head_len = scale_px(10, face_r);
    int16_t neck_r = (int16_t)(hand_len - head_len);
    if (neck_r < (int16_t)(base_r + scale_px(4, face_r))) neck_r = (int16_t)(base_r + scale_px(4, face_r));
    const int16_t tip_r  = hand_len;

#ifdef PBL_COLOR
    const int16_t base_w = scale_px(9, face_r);
    const int16_t neck_w = scale_px(5, face_r);
    const GColor outline = GColorDarkGray;
#else
    const int16_t base_w = scale_px(7, face_r);
    const int16_t neck_w = scale_px(4, face_r);
    const GColor outline = GColorBlack;
#endif

    const GPoint base = (GPoint){
      .x = (int16_t)(c.x + (int32_t)ux * base_r / TRIG_MAX_RATIO),
      .y = (int16_t)(c.y + (int32_t)uy * base_r / TRIG_MAX_RATIO),
    };
    const GPoint neck = (GPoint){
      .x = (int16_t)(c.x + (int32_t)ux * neck_r / TRIG_MAX_RATIO),
      .y = (int16_t)(c.y + (int32_t)uy * neck_r / TRIG_MAX_RATIO),
    };
    const GPoint tip = (GPoint){
      .x = (int16_t)(c.x + (int32_t)ux * tip_r / TRIG_MAX_RATIO),
      .y = (int16_t)(c.y + (int32_t)uy * tip_r / TRIG_MAX_RATIO),
    };

    const int16_t bdx = (int16_t)((int32_t)px * (base_w / 2) / TRIG_MAX_RATIO);
    const int16_t bdy = (int16_t)((int32_t)py * (base_w / 2) / TRIG_MAX_RATIO);
    const int16_t ndx = (int16_t)((int32_t)px * (neck_w / 2) / TRIG_MAX_RATIO);
    const int16_t ndy = (int16_t)((int32_t)py * (neck_w / 2) / TRIG_MAX_RATIO);

    s_hand_points[0] = GPoint(base.x + bdx, base.y + bdy);
    s_hand_points[1] = GPoint(neck.x + ndx, neck.y + ndy);
    s_hand_points[2] = tip;
    s_hand_points[3] = GPoint(neck.x - ndx, neck.y - ndy);
    s_hand_points[4] = GPoint(base.x - bdx, base.y - bdy);

    s_hand_path->num_points = (uint32_t)(sizeof(s_hand_points) / sizeof(s_hand_points[0]));
    s_hand_path->rotation = 0;
    s_hand_path->offset = GPoint(0, 0);

    graphics_context_set_fill_color(ctx, GColorWhite);
    gpath_draw_filled(ctx, s_hand_path);
    if (s_hand_half_path) {
      s_hand_half_points[0] = GPoint(base.x - bdx, base.y - bdy);
      s_hand_half_points[1] = base;
      s_hand_half_points[2] = tip;
      s_hand_half_points[3] = GPoint(neck.x - ndx, neck.y - ndy);
      s_hand_half_path->num_points = 4;
      s_hand_half_path->rotation = 0;
      s_hand_half_path->offset = GPoint(0, 0);
      graphics_context_set_fill_color(ctx, GColorDarkGray);
      gpath_draw_filled(ctx, s_hand_half_path);
      graphics_context_set_stroke_color(ctx, GColorDarkGray);
      graphics_context_set_stroke_width(ctx, 1);
      graphics_draw_line(ctx, base, tip);
    }
    graphics_context_set_stroke_color(ctx, outline);
    graphics_context_set_stroke_width(ctx, 1);
    gpath_draw_outline(ctx, s_hand_path);

    const int16_t hub_r = scale_px(6, face_r);
    graphics_context_set_fill_color(ctx, GColorWhite);
    graphics_fill_circle(ctx, c, hub_r);
    if (s_hand_half_path) {
      const int32_t pxx = cos_lookup(hand_angle);
      const int32_t pyy = sin_lookup(hand_angle);
      graphics_context_set_fill_color(ctx, GColorDarkGray);
      graphics_fill_circle(ctx,
        GPoint((int16_t)(c.x - (int32_t)pxx * hub_r / 3 / TRIG_MAX_RATIO),
               (int16_t)(c.y - (int32_t)pyy * hub_r / 3 / TRIG_MAX_RATIO)),
        (int16_t)(hub_r * 2 / 3));
    }
    graphics_context_set_stroke_color(ctx, outline);
    graphics_draw_circle(ctx, c, hub_r);
  } else {
    const int16_t x = c.x + (int16_t)((int32_t)sin_lookup(hand_angle) * hand_len / TRIG_MAX_RATIO);
    const int16_t y = c.y - (int16_t)((int32_t)cos_lookup(hand_angle) * hand_len / TRIG_MAX_RATIO);
    const int32_t pxx = cos_lookup(hand_angle);
    const int32_t pyy = sin_lookup(hand_angle);
    const int16_t ox = (int16_t)((int32_t)pxx * 1 / TRIG_MAX_RATIO);
    const int16_t oy = (int16_t)((int32_t)pyy * 1 / TRIG_MAX_RATIO);
    graphics_context_set_stroke_width(ctx, 2);
    graphics_context_set_stroke_color(ctx, GColorWhite);
    graphics_draw_line(ctx, GPoint((int16_t)(c.x + ox), (int16_t)(c.y + oy)), GPoint((int16_t)(x + ox), (int16_t)(y + oy)));
    graphics_context_set_stroke_color(ctx, GColorDarkGray);
    graphics_draw_line(ctx, GPoint((int16_t)(c.x - ox), (int16_t)(c.y - oy)), GPoint((int16_t)(x - ox), (int16_t)(y - oy)));
    graphics_context_set_fill_color(ctx, GColorWhite);
    graphics_fill_circle(ctx, c, scale_px(4, face_r));
  }

  if (display_mode != YES_DISPLAY_MODE_STRICT_MINIMALISM) {
    char time_buf[12];
    clock_copy_time_string(time_buf, sizeof(time_buf));

    const int16_t time_h = minimal
      ? ((min_dim >= 200) ? scale_px(42, face_r) : scale_px(34, face_r))
      : ((min_dim >= 200) ? scale_px(34, face_r) : scale_px(28, face_r));
    int16_t y_center;
    if (minimal) {
      y_center = (int16_t)(c.y - scale_px(20, face_r));
    } else {
      const int16_t ring_center_r = (int16_t)(face_r - (int16_t)moon_inset);
      const int16_t ring_inner_r = (int16_t)(ring_center_r - (int16_t)(moon_up_thickness / 2));
      y_center = (int16_t)(c.y - ring_inner_r / 2);
    }

    const GColor time_col = top_is_night ? GColorWhite : GColorBlack;
    graphics_context_set_text_color(ctx, time_col);
    GFont f_time;
    if (minimal) {
      const bool use_leco = (min_dim >= 200) && clock_is_24h_style();
      f_time = fonts_get_system_font(use_leco ? FONT_KEY_LECO_36_BOLD_NUMBERS
                                              : FONT_KEY_GOTHIC_28_BOLD);
    } else {
      f_time = fonts_get_system_font((min_dim >= 200) ? FONT_KEY_GOTHIC_28_BOLD
                                                      : FONT_KEY_GOTHIC_24_BOLD);
    }

    const GRect time_rect = GRect(0, (int16_t)(y_center - time_h / 2), bounds.size.w, time_h);
    graphics_draw_text(ctx, time_buf, f_time,
                       time_rect,
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
  }
}

void yes_draw_face(Layer *layer, GContext *ctx,
                     bool debug,
                     bool net_on,
                     bool have_loc,
                     bool have_sun,
                     bool have_moon,
                     bool have_tide,
                     int32_t tide_last_unix,
                     int32_t tide_next_unix,
                     bool tide_next_is_high,
                     int16_t tide_level_x10,
                     bool tide_level_is_ft,
                     bool alt_valid,
                     int32_t alt_m,
                     bool alt_is_ft,
                     bool battery_alert,
                     uint8_t battery_percent,
                     bool have_weather,
                     int16_t weather_temp_c10,
                     uint8_t weather_code,
                     bool weather_is_day,
                     bool weather_is_f,
                     int16_t weather_wind_spd_x10,
                     int16_t weather_wind_dir_deg,
                     int16_t weather_precip_x10,
                     int16_t weather_uv_x10,
                     int16_t weather_pressure_hpa_x10,
                     bool have_phase,
                     int32_t moon_phase_e6,
                     int display_mode,
                     int twilight_mode,
                     const GeoLoc *loc,
                     const SunTimes *sun_times,
                     const MoonTimes *moon_times) {
  const GRect bounds = layer_get_bounds(layer);
  const GPoint c = grect_center_point(&bounds);
  const int min_dim = (int)MIN(bounds.size.w, bounds.size.h);
#ifndef PBL_ROUND
  s_draw_min_dim = min_dim;
#endif
  const int16_t face_r = (int16_t)(min_dim / 2);

  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_rect(ctx, bounds, 0, GCornerNone);

#if ENABLE_DEBUG_SCREEN
  if (debug) {
    char buf0[32], buf1[32], buf2[32], buf3[32], buf4[32], buf5[32];

    char time_buf[12];
    clock_copy_time_string(time_buf, sizeof(time_buf));

    if (loc && loc->valid) {
      const int off = (int)yes_tz_offset_min(loc);
      const int sign = (off < 0) ? -1 : 1;
      const int aoff = off * sign;
      const int hh = aoff / 60;
      const int mm = aoff % 60;
      snprintf(buf0, sizeof(buf0), "DEBUG  %s", time_buf);
      snprintf(buf1, sizeof(buf1), "TZ UTC%c%02d:%02d  NET:%s",
               (sign < 0) ? '-' : '+', hh, mm, net_on ? "ON" : "OFF");
      char lat_s[16], lon_s[16];
      format_deg2_from_e6(lat_s, sizeof(lat_s), loc->lat_e6);
      format_deg2_from_e6(lon_s, sizeof(lon_s), loc->lon_e6);
      snprintf(buf4, sizeof(buf4), "LAT %s  LON %s", lat_s, lon_s);
    } else {
      snprintf(buf0, sizeof(buf0), "DEBUG  %s", time_buf);
      snprintf(buf1, sizeof(buf1), "TZ --  NET:%s", net_on ? "ON" : "OFF");
      snprintf(buf4, sizeof(buf4), "LAT/LON --");
    }

    if (sun_times && sun_times->valid && !sun_times->always_day && !sun_times->always_night) {
      snprintf(buf2, sizeof(buf2), "SR %02d:%02d  SS %02d:%02d",
               sun_times->sunrise_min / 60, sun_times->sunrise_min % 60,
               sun_times->sunset_min / 60,  sun_times->sunset_min % 60);
    } else if (sun_times && sun_times->valid && sun_times->always_day) {
      snprintf(buf2, sizeof(buf2), "SUN: ALWAYS DAY");
    } else if (sun_times && sun_times->valid && sun_times->always_night) {
      snprintf(buf2, sizeof(buf2), "SUN: ALWAYS NIGHT");
    } else {
      snprintf(buf2, sizeof(buf2), "SUN: --");
    }

    if (moon_times && moon_times->valid && !moon_times->always_up && !moon_times->always_down) {
      snprintf(buf3, sizeof(buf3), "MR %02d:%02d  MS %02d:%02d",
               moon_times->moonrise_min / 60, moon_times->moonrise_min % 60,
               moon_times->moonset_min / 60,  moon_times->moonset_min % 60);
    } else if (moon_times && moon_times->valid && moon_times->always_up) {
      snprintf(buf3, sizeof(buf3), "MOON: ALWAYS UP");
    } else if (moon_times && moon_times->valid && moon_times->always_down) {
      snprintf(buf3, sizeof(buf3), "MOON: ALWAYS DOWN");
    } else {
      snprintf(buf3, sizeof(buf3), "MOON: --");
    }

    if (have_tide && tide_last_unix > 0 && tide_next_unix > tide_last_unix) {
      const int mins = (int)((tide_next_unix - (int32_t)time(NULL)) / 60);
      snprintf(buf5, sizeof(buf5), "TIDE next %s in %dm", tide_next_is_high ? "H" : "L", mins);
    } else {
      snprintf(buf5, sizeof(buf5), "TIDE: --");
    }

    graphics_context_set_text_color(ctx, GColorWhite);
    const GFont f_dbg0 = (min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD)
                                          : fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
    const GFont f_dbg = (min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_24)
                                         : fonts_get_system_font(FONT_KEY_GOTHIC_18);

    const GFont f_hint = (min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_18)
                                          : fonts_get_system_font(FONT_KEY_GOTHIC_14);
    const int16_t hint_h = (min_dim >= 200) ? scale_px(22, face_r) : scale_px(18, face_r);

    // Layout: stack lines using actual font heights with minimal gaps so everything fits above the hint.
    const int16_t gap = scale_px(1, face_r);
    const int16_t top_y_default = scale_px(6, face_r);
    const int16_t max_y = (int16_t)(bounds.size.h - hint_h);

    const int16_t h0 = (int16_t)graphics_text_layout_get_content_size(
      buf0, f_dbg0, GRect(0, 0, bounds.size.w, bounds.size.h),
      GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter
    ).h;
    const int16_t h = (int16_t)graphics_text_layout_get_content_size(
      "Ag", f_dbg, GRect(0, 0, bounds.size.w, bounds.size.h),
      GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter
    ).h;

    // Total height for 6 lines with 5 gaps.
    int16_t total = (int16_t)(h0 + 5 * h + 5 * gap);
    int16_t top_y = top_y_default;
    int16_t use_gap = gap;
    const int16_t avail = (int16_t)(max_y - top_y_default);
    if (avail > 0 && total > avail) {
      // Tighten up if needed.
      use_gap = 0;
      top_y = 0;
      total = (int16_t)(h0 + 5 * h);
    }

    int16_t y = top_y;
    graphics_draw_text(ctx, buf0, f_dbg0,
                       GRect(0, y, bounds.size.w, h0),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
    y = (int16_t)(y + h0 + use_gap);
    graphics_draw_text(ctx, buf1, f_dbg,
                       GRect(0, y, bounds.size.w, h),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
    y = (int16_t)(y + h + use_gap);
    graphics_draw_text(ctx, buf4, f_dbg,
                       GRect(0, y, bounds.size.w, h),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
    y = (int16_t)(y + h + use_gap);
    graphics_draw_text(ctx, buf2, f_dbg,
                       GRect(0, y, bounds.size.w, h),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
    y = (int16_t)(y + h + use_gap);
    graphics_draw_text(ctx, buf3, f_dbg,
                       GRect(0, y, bounds.size.w, h),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
    y = (int16_t)(y + h + use_gap);
    // Clamp last line to stay above hint.
    int16_t y5 = y;
    if ((int16_t)(y5 + h) > max_y) y5 = (int16_t)(max_y - h);
    graphics_draw_text(ctx, buf5, f_dbg,
                       GRect(0, y5, bounds.size.w, h),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);

    graphics_draw_text(ctx, yes_i18n_text(YES_TEXT_TAP_EXIT_DEBUG), f_hint,
                       GRect(0, (int16_t)(bounds.size.h - hint_h), bounds.size.w, hint_h),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
    return;
  }
#else
  (void)debug;
  (void)net_on;
#endif

  // Loading/progress screen: avoid flashing obviously wrong times while data is still arriving.
  if (!(have_loc && have_sun)) {
    graphics_context_set_text_color(ctx, GColorWhite);
    const bool big = (min_dim >= 200);
    const GFont f_title = big ? fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD)
                              : fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
    const GFont f_body = big ? fonts_get_system_font(FONT_KEY_GOTHIC_24)
                             : fonts_get_system_font(FONT_KEY_GOTHIC_18);
    const GFont f_prog = big ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
                             : fonts_get_system_font(FONT_KEY_GOTHIC_14);

    const int16_t title_y = (int16_t)scale_px(18, face_r);
    const int16_t msg_y   = (int16_t)(title_y + scale_px(28, face_r));
    const int16_t prog_y  = (int16_t)(msg_y + scale_px(26, face_r));

    graphics_draw_text(ctx, yes_i18n_text(YES_TEXT_LOADING), f_title,
                       GRect(0, title_y, bounds.size.w, scale_px(28, face_r)),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);

    const char *msg = yes_i18n_text(YES_TEXT_WAITING_DATA);
    if (!have_loc) msg = yes_i18n_text(YES_TEXT_GETTING_LOCATION);
    else if (!have_sun) msg = yes_i18n_text(YES_TEXT_COMPUTING_SUN);

    graphics_draw_text(ctx, msg, f_body,
                       GRect(0, msg_y, bounds.size.w, scale_px(26, face_r)),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);

    // Progress: 2 steps (loc, sun)
    int done = (have_loc ? 1 : 0) + (have_sun ? 1 : 0);
    char prog[16];
    snprintf(prog, sizeof(prog), "%d/2", done);
    const int16_t prog_h = scale_px(18, face_r);
    graphics_draw_text(ctx, prog, f_prog,
                       GRect(0, prog_y, bounds.size.w, prog_h),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);

    // Simple spinner hand
    const int32_t a = (int32_t)((time(NULL) % 60) * (TRIG_MAX_ANGLE / 60));
    const int16_t r0 = scale_px(10, face_r);
    const int16_t r1 = scale_px(22, face_r);
    // Place spinner slightly lower to avoid touching the status text on small screens.
    const int16_t prog_pad = scale_px(6, face_r);
    const int16_t min_cy = (int16_t)(prog_y + prog_h + prog_pad + r1);
    int16_t cy = (int16_t)(c.y + scale_px(18, face_r));
    if (cy < min_cy) cy = min_cy;
    cy = (int16_t)MIN((int)(bounds.size.h - (r1 + scale_px(6, face_r))), (int)cy);
    const GPoint cc = GPoint(c.x, cy);
    const GPoint p0 = (GPoint){
      .x = (int16_t)(cc.x + (int32_t)sin_lookup(a) * r0 / TRIG_MAX_RATIO),
      .y = (int16_t)(cc.y - (int32_t)cos_lookup(a) * r0 / TRIG_MAX_RATIO),
    };
    const GPoint p1 = (GPoint){
      .x = (int16_t)(cc.x + (int32_t)sin_lookup(a) * r1 / TRIG_MAX_RATIO),
      .y = (int16_t)(cc.y - (int32_t)cos_lookup(a) * r1 / TRIG_MAX_RATIO),
    };
    graphics_context_set_stroke_color(ctx, GColorWhite);
    graphics_context_set_stroke_width(ctx, 2);
    graphics_draw_line(ctx, p0, p1);
    graphics_draw_circle(ctx, cc, r1);
    return;
  }

#ifdef PBL_COLOR
  const GColor col_solar_night = GColorOxfordBlue;
  const GColor col_solar_day = GColorCeleste;
  const GColor col_moon_base = GColorDarkGray;
  const GColor col_moon_up = GColorWhite;
#else
  const GColor col_solar_night = GColorBlack;
  const GColor col_solar_day = GColorWhite;
  // On B/W displays, use a darker shade for the "moon down" background ring so the "moon up"
  // segment (white) is distinguishable.
  const GColor col_moon_base = GColorDarkGray;
  const GColor col_moon_up = GColorWhite;
#endif

  // Minimalism / Strict Minimalism: no hour scale/labels, so the dial can expand to the
  // display edges. Keep a small margin so the moon ring does not clip.
  const bool minimal = (display_mode == YES_DISPLAY_MODE_MINIMALISM ||
                        display_mode == YES_DISPLAY_MODE_STRICT_MINIMALISM);
  // Leave enough margin for corner complications and digital time so text
  // does not intrude into the moon ring / solar disk.
  const uint16_t moon_inset = minimal
    ? (uint16_t)scale_px(10, face_r)
    : (uint16_t)scale_px(22, face_r);
#ifdef PBL_COLOR
  const uint16_t moon_base_thickness = (uint16_t)scale_px(5, face_r);
  const uint16_t moon_up_thickness = (uint16_t)scale_px(5, face_r);
#else
  const uint16_t moon_base_thickness = (uint16_t)scale_px(2, face_r);
  const uint16_t moon_up_thickness = (uint16_t)scale_px(5, face_r);
#endif

  // Solar disk inset: inner edge of ring is at (moon_inset + thickness/2)
  const uint16_t solar_inset = (uint16_t)(moon_inset + (moon_up_thickness / 2));
  // Night wedge should be slightly smaller than the day disk.
  // Make it a bit bigger by reducing the extra inset.
  const uint16_t night_inset = (uint16_t)(solar_inset + (uint16_t)scale_px(1, face_r));
  bool top_is_night = false;

  // Paint order as requested:
  // 1) dark moon background as a disk (gets cut out by the solar day disk)
  draw_ring_base_disk(ctx, bounds, moon_inset, moon_base_thickness, col_moon_base);

  // 2) moon-up ring segment as an arc
  if (moon_times && moon_times->valid) {
    if (moon_times->always_up) {
      draw_ring_arc(ctx, bounds, moon_inset, moon_up_thickness, 0, TRIG_MAX_ANGLE, col_moon_up);
    } else if (!moon_times->always_down) {
      const int32_t a_rise = angle_from_local_minutes_24h(moon_times->moonrise_min);
      const int32_t a_set  = angle_from_local_minutes_24h(moon_times->moonset_min);
      draw_ring_arc(ctx, bounds, moon_inset, moon_up_thickness, a_rise, a_set, col_moon_up);
    }
  }

  // 3) solar night disc as a circle
  if (sun_times && sun_times->valid) {
    graphics_context_set_fill_color(ctx, sun_times->always_day ? col_solar_day : col_solar_night);
    graphics_fill_circle(ctx, c, (int16_t)(MIN(bounds.size.w, bounds.size.h) / 2 - solar_inset));

    // 4) day wedge (radius reduced by a little)
    if (sun_times->always_day) {
      top_is_night = false;
    } else if (sun_times->always_night) {
      top_is_night = true;
    } else {
      const int32_t a_sunrise = angle_from_local_minutes_24h(sun_times->sunrise_min);
      const int32_t a_sunset  = angle_from_local_minutes_24h(sun_times->sunset_min);
      fill_radial_wedge(ctx, bounds, night_inset, a_sunrise, a_sunset, col_solar_day);
      top_is_night = !angle_in_sweep(0, a_sunrise, a_sunset);
      // Blue/golden hour bands (None / Lined / Full).
      {
        const int16_t solar_r_tw = (int16_t)(MIN(bounds.size.w, bounds.size.h) / 2 - solar_inset);
        const int16_t hub_r = scale_px(6, face_r);
        draw_twilight_bands(ctx, bounds, night_inset, c, solar_r_tw, hub_r,
                            sun_times->sunrise_min, sun_times->sunset_min, twilight_mode);
      }
    }
  }

  if (!minimal) {
    draw_outer_scale(ctx, bounds, moon_inset, moon_up_thickness);
  }

  // Moon phase disk (original size; phase geometry fixed above).
  {
    const int moon_r = scale_px(9, face_r);
    const GPoint moon_c = GPoint(c.x, (int16_t)(c.y + min_dim / 5));
    double phase = moon_phase_0_1(time(NULL)); // fallback
    if (have_phase) {
      int32_t p = moon_phase_e6;
      if (p < 0) p = 0;
      if (p > 1000000) p = 1000000;
      phase = (double)p / 1000000.0;
    }
    draw_moon(ctx, moon_c, moon_r, phase, col_solar_night);
  }

  const bool use_face_cache = (min_dim >= 200);
  const bool cache_ok = use_face_cache && s_face_cache_valid && s_face_cache
      && s_face_cache_min_dim == min_dim
      && s_face_cache_display_mode == display_mode
      && s_face_cache_twilight_mode == twilight_mode;
  if (cache_ok) {
    graphics_draw_bitmap_in_rect(ctx, s_face_cache, bounds);
    draw_hand_and_time(ctx, bounds, c, face_r, min_dim, moon_inset, moon_up_thickness,
                       solar_inset, top_is_night, display_mode, minimal, loc);
    return;
  }

  if (use_face_cache && !s_face_cache_valid) {
    GBitmap *captured = graphics_capture_frame_buffer(ctx);
    if (captured) {
      GBitmap *copy = copy_gbitmap(captured);
      graphics_release_frame_buffer(ctx, captured);
      if (copy) {
        if (s_face_cache) gbitmap_destroy(s_face_cache);
        s_face_cache = copy;
        s_face_cache_valid = true;
        s_face_cache_min_dim = min_dim;
        s_face_cache_display_mode = display_mode;
        s_face_cache_twilight_mode = twilight_mode;
      }
    }
  }

  draw_hand_and_time(ctx, bounds, c, face_r, min_dim, moon_inset, moon_up_thickness,
                     solar_inset, top_is_night, display_mode, minimal, loc);

  // Corner: top-left is now drawn in the overlay layer (`yes_draw_corners`) so that
  // complication alternation doesn't force a full watchface redraw.

  // Corner: top-right date is drawn in the overlay layer (`yes_draw_corners`) so that
  // year/weekday alternation doesn't force a full watchface redraw.

  // Corner: bottom-left weather is now drawn in the overlay layer (`yes_draw_corners`) so that
  // complication alternation doesn't force a full watchface redraw.

  // Bottom-right complications are now drawn in the overlay layer (`yes_draw_corners`) so that
  // complication alternation doesn't force a full watchface redraw.

  // No placeholder text here; startup loading screen handles missing inputs.
}

#ifndef PBL_ROUND
static int parse_corner_spec(const char *spec, uint8_t *out, int max) {
  int n = 0;
  if (!spec || !spec[0]) return 0;
  const char *p = spec;
  while (*p && n < max) {
    while (*p == ',' || *p == ' ') p++;
    if (!*p) break;
    int v = 0;
    bool any = false;
    while (*p >= '0' && *p <= '9') {
      v = v * 10 + (*p - '0');
      any = true;
      p++;
    }
    if (any && v > 0 && v < 256) out[n++] = (uint8_t)v;
    while (*p && *p != ',') p++;
  }
  return n;
}

static const char *corner_spec_or_default(const char *spec, const char *fallback) {
  return (spec && spec[0]) ? spec : fallback;
}

static bool plugin_slot_available(const CornerCtx *c, int slot) {
  if (!c->corners || slot < 0 || slot >= YES_PLUGIN_SLOT_COUNT) return false;
  return c->corners->plugin_text[slot][0] != '\0';
}

static bool reading_available(const CornerCtx *c, uint8_t id) {
  switch (id) {
    case YES_READ_BT: return tl_avail_bt(c);
    case YES_READ_BATTERY: return tl_avail_batt(c);
    case YES_READ_STEPS: return tl_avail_steps(c);
    case YES_READ_DATE: return true;
    case YES_READ_WX_TEMP: return wx_avail_temp(c);
    case YES_READ_WX_WIND: return wx_avail_wind(c);
    case YES_READ_WX_PRECIP: return wx_avail_precip(c);
    case YES_READ_WX_UV: return wx_avail_uv(c);
    case YES_READ_WX_PRESSURE: return wx_avail_p(c);
    case YES_READ_TIDE: return br_avail_tide(c);
    case YES_READ_ALT: return br_avail_alt(c);
    case YES_READ_SUN: return br_avail_sun(c);
    case YES_READ_MOON: return br_avail_moon(c);
    case YES_READ_MOON_AGE: return br_avail_age(c);
    default:
      if (id >= YES_READ_PLUGIN0 && id < YES_READ_PLUGIN0 + YES_PLUGIN_SLOT_COUNT) {
        return plugin_slot_available(c, id - YES_READ_PLUGIN0);
      }
      return false;
  }
}

static bool reading_exclusive(const CornerCtx *c, uint8_t id) {
  if (id == YES_READ_BT && tl_avail_bt(c)) return true;
  if (id == YES_READ_TIDE && br_avail_tide(c)) return true;
  return false;
}

static bool corner_is_right(const CornerCtx *c) {
  return c->corner_id == 1 || c->corner_id == 3;
}

static bool corner_is_top(const CornerCtx *c) {
  return c->corner_id == 0 || c->corner_id == 1;
}

static void draw_generic_corner_text(const CornerCtx *c, const char *text) {
  if (!text || !text[0]) return;
  const int16_t pad = c->corner_pad;
  const int16_t h = (c->min_dim >= 200) ? scale_px(24, c->face_r) : scale_px(20, c->face_r);
  const GFont f = (c->min_dim >= 200) ? fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
                                      : fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
  const int16_t w = (int16_t)(c->bounds.size.w / 2 - pad);
  const int16_t x = corner_is_right(c) ? (int16_t)(c->bounds.size.w - pad - w) : pad;
  int16_t y = pad;
  if (!corner_is_top(c)) {
    const GSize tsz = graphics_text_layout_get_content_size(
      text, f, GRect(0, 0, w, h),
      GTextOverflowModeTrailingEllipsis,
      corner_is_right(c) ? GTextAlignmentRight : GTextAlignmentLeft
    );
    const int16_t th = tsz.h > 0 ? (int16_t)tsz.h : h;
    y = (int16_t)(c->bounds.size.h - pad - th);
  }
  graphics_context_set_text_color(c->ctx, c->color_txt);
  graphics_draw_text(c->ctx, text, f,
                     GRect(x, y, w, h),
                     GTextOverflowModeTrailingEllipsis,
                     corner_is_right(c) ? GTextAlignmentRight : GTextAlignmentLeft,
                     NULL);
}

static void format_generic_reading(const CornerCtx *c, uint8_t id, char *buf, size_t n) {
  buf[0] = '\0';
  switch (id) {
    case YES_READ_BT:
      snprintf(buf, n, "BT");
      break;
    case YES_READ_BATTERY:
      snprintf(buf, n, "%d%%", (int)c->battery_percent);
      break;
    case YES_READ_STEPS: {
      const int steps = tl_steps_count_cached();
      if (steps >= 10000) snprintf(buf, n, "%dk", steps / 1000);
      else if (steps > 0) snprintf(buf, n, "%d", steps);
      break;
    }
    case YES_READ_DATE: {
      struct tm tm_loc;
      if (yes_local_tm_now(c->loc, &tm_loc, NULL)) {
        strftime(buf, n, "%b %e", &tm_loc);
      }
      break;
    }
    case YES_READ_WX_TEMP: {
      int t_disp = (int)c->weather_temp_c10;
      if (c->weather_is_f) {
        const int32_t num = (int32_t)t_disp * 9;
        const int32_t div = (num >= 0) ? ((num + 2) / 5) : ((num - 2) / 5);
        t_disp = (int)(div + 320);
      }
      const int t_abs = t_disp < 0 ? -t_disp : t_disp;
      snprintf(buf, n, "%s%d°", (t_disp < 0 ? "-" : ""), t_abs / 10);
      break;
    }
    case YES_READ_WX_WIND: {
      const int spd_abs = c->weather_wind_spd_x10 < 0 ? -c->weather_wind_spd_x10 : c->weather_wind_spd_x10;
      const int idx = (int)(((c->weather_wind_dir_deg % 360) + 22) / 45) & 7;
      snprintf(buf, n, "%s %d", yes_i18n_compass(idx), (spd_abs + 5) / 10);
      break;
    }
    case YES_READ_WX_PRECIP: {
      const int pr_abs = c->weather_precip_x10 < 0 ? -c->weather_precip_x10 : c->weather_precip_x10;
      if (c->weather_precip_is_pct) snprintf(buf, n, "%d%%", pr_abs / 10);
      else snprintf(buf, n, "%d.%d%s", pr_abs / 10, pr_abs % 10, c->weather_is_f ? "in" : "mm");
      break;
    }
    case YES_READ_WX_UV:
      snprintf(buf, n, "UV %d", ((int)c->weather_uv_x10 + 5) / 10);
      break;
    case YES_READ_WX_PRESSURE:
      snprintf(buf, n, "%dhPa", ((int)c->weather_pressure_hpa_x10 + 5) / 10);
      break;
    case YES_READ_ALT: {
      int32_t v = c->alt_m;
      const bool neg = v < 0;
      if (v < 0) v = -v;
      int32_t disp = c->alt_is_ft ? (int32_t)((v * 3281 + 500) / 1000) : v;
      snprintf(buf, n, "%s%ld%s", neg ? "-" : "", (long)disp, c->alt_is_ft ? "ft" : "m");
      break;
    }
    case YES_READ_TIDE:
      snprintf(buf, n, "%s", c->tide_next_is_high ? "High" : "Low");
      break;
    default:
      if (id >= YES_READ_PLUGIN0 && id < YES_READ_PLUGIN0 + YES_PLUGIN_SLOT_COUNT && c->corners) {
        snprintf(buf, n, "%s", c->corners->plugin_text[id - YES_READ_PLUGIN0]);
      }
      break;
  }
}

// always_inline: Basalt's stack is tight once native weather/moon drawers run.
static inline __attribute__((always_inline)) void draw_reading(const CornerCtx *c, uint8_t id) {
  const bool native_tl = (c->corner_id == 0);
  const bool native_tr = (c->corner_id == 1);
  const bool native_bl = (c->corner_id == 2);
  const bool native_br = (c->corner_id == 3);

  if (id == YES_READ_BT && native_tl) { tl_draw_bt(c); return; }
  if (id == YES_READ_BATTERY && native_tl) { tl_draw_batt(c); return; }
  if (id == YES_READ_STEPS && native_tl) { tl_draw_steps(c); return; }
  if (id == YES_READ_DATE && native_tr) {
    draw_top_right_date(c, c->display_mode == YES_DISPLAY_MODE_MINIMALISM);
    return;
  }
  if (native_bl) {
    if (id == YES_READ_WX_TEMP) { wx_draw_temp(c); return; }
    if (id == YES_READ_WX_WIND) { wx_draw_wind(c); return; }
    if (id == YES_READ_WX_PRECIP) { wx_draw_precip(c); return; }
    if (id == YES_READ_WX_UV) { wx_draw_uv(c); return; }
    if (id == YES_READ_WX_PRESSURE) { wx_draw_pressure(c); return; }
  }
  if (native_br) {
    if (id == YES_READ_TIDE) { br_draw_tide(c); return; }
    if (id == YES_READ_ALT) { br_draw_alt(c); return; }
    if (id == YES_READ_SUN) { br_draw_sun_cd(c); return; }
    if (id == YES_READ_MOON) { br_draw_moon_cd(c); return; }
    if (id == YES_READ_MOON_AGE) { br_draw_moon_age(c); return; }
  }

  static char buf[YES_PLUGIN_TEXT_LEN];
  format_generic_reading(c, id, buf, sizeof(buf));
  if (!buf[0] && (id == YES_READ_SUN || id == YES_READ_MOON || id == YES_READ_MOON_AGE)) {
    if (id == YES_READ_SUN && c->sun_times && c->sun_times->valid) {
      snprintf(buf, sizeof(buf), "Sun");
    } else if (id == YES_READ_MOON && c->moon_times && c->moon_times->valid) {
      snprintf(buf, sizeof(buf), "Moon");
    } else if (id == YES_READ_MOON_AGE && c->have_phase) {
      const int32_t days_x10000 = (int32_t)(((int64_t)c->moon_phase_e6 * 295306LL + 500000LL) / 1000000LL);
      const int32_t days_x10 = (days_x10000 + 500) / 1000;
      snprintf(buf, sizeof(buf), "%d.%dd", (int)(days_x10 / 10), (int)(days_x10 % 10));
    }
  }
  draw_generic_corner_text(c, buf);
}

static inline __attribute__((always_inline)) void draw_configured_corner(CornerCtx *c, const char *spec, const char *fallback) {
  static uint8_t ids[YES_CORNER_MAX_READINGS];
  const int n = parse_corner_spec(corner_spec_or_default(spec, fallback), ids, YES_CORNER_MAX_READINGS);
  if (n <= 0) return;

  for (int i = 0; i < n; i++) {
    if (reading_exclusive(c, ids[i]) && reading_available(c, ids[i])) {
      draw_reading(c, ids[i]);
      return;
    }
  }

  static uint8_t avail[YES_CORNER_MAX_READINGS];
  int an = 0;
  for (int i = 0; i < n; i++) {
    if (reading_available(c, ids[i])) avail[an++] = ids[i];
  }
  if (an <= 0) return;

  const int cycle_sec = (c->ui_update_interval_sec == 10 || c->ui_update_interval_sec == 30 || c->ui_update_interval_sec == 60)
    ? c->ui_update_interval_sec
    : 5;
  const int k = (int)((time(NULL) / cycle_sec) % (time_t)an);
  draw_reading(c, avail[k]);
}

void yes_draw_corners(Layer *layer, GContext *ctx,
                      bool debug,
                      bool have_loc,
                      bool have_sun,
                      bool have_moon,
                      bool have_tide,
                      int32_t tide_last_unix,
                      int32_t tide_next_unix,
                      bool tide_next_is_high,
                      int16_t tide_level_x10,
                      bool tide_level_is_ft,
                      bool alt_valid,
                      int32_t alt_m,
                      bool alt_is_ft,
                      bool battery_alert,
                      uint8_t battery_percent,
                      bool have_weather,
                      int16_t weather_temp_c10,
                      uint8_t weather_code,
                      bool weather_is_day,
                      bool weather_is_f,
                      int16_t weather_wind_spd_x10,
                      int16_t weather_wind_dir_deg,
                      int16_t weather_precip_x10,
                      bool weather_precip_is_pct,
                      int16_t weather_uv_x10,
                      int16_t weather_pressure_hpa_x10,
                      bool have_phase,
                      int32_t moon_phase_e6,
                      int ui_update_interval_sec,
                      int display_mode,
                      const GeoLoc *loc,
                      const SunTimes *sun_times,
                      const MoonTimes *moon_times,
                      const YesCornerState *corners) {
  (void)layer;
  // Mirror the old behavior: no corners on debug or loading screen.
  if (debug) return;
  if (!(have_loc && have_sun)) return;
  // Strict Minimalism: suppress all corner complications.
  if (display_mode == YES_DISPLAY_MODE_STRICT_MINIMALISM) return;

  const GRect bounds = layer_get_bounds(layer);
  const int min_dim = (int)MIN(bounds.size.w, bounds.size.h);
#ifndef PBL_ROUND
  s_draw_min_dim = min_dim;
#endif
  const int16_t face_r = (int16_t)(min_dim / 2);
  const int16_t corner_pad = scale_px(6, face_r);

  // Construct a shared context for slot implementations.
  // Keep this off the stack: native weather/tide drawers already use a deep frame.
  static CornerCtx cc;
  cc = (CornerCtx){
    .ctx = ctx,
    .bounds = bounds,
    .face_r = face_r,
    .corner_pad = corner_pad,
    .color_txt = GColorWhite,
    .color_base = GColorDarkGray,
    .color_prog = GColorWhite,
    .have_tide = have_tide,
    .tide_last_unix = tide_last_unix,
    .tide_next_unix = tide_next_unix,
    .tide_next_is_high = tide_next_is_high,
    .tide_level_x10 = tide_level_x10,
    .tide_level_is_ft = tide_level_is_ft,
    .alt_valid = alt_valid,
    .alt_m = alt_m,
    .alt_is_ft = alt_is_ft,
    .have_weather = have_weather,
    .weather_temp_c10 = weather_temp_c10,
    .weather_code = weather_code,
    .weather_is_day = weather_is_day,
    .weather_is_f = weather_is_f,
    .weather_wind_spd_x10 = weather_wind_spd_x10,
    .weather_wind_dir_deg = weather_wind_dir_deg,
    .weather_precip_x10 = weather_precip_x10,
    .weather_precip_is_pct = weather_precip_is_pct,
    .weather_uv_x10 = weather_uv_x10,
    .weather_pressure_hpa_x10 = weather_pressure_hpa_x10,
    .battery_alert = battery_alert,
    .battery_percent = battery_percent,
    .have_phase = have_phase,
    .moon_phase_e6 = moon_phase_e6,
    .loc = loc,
    .sun_times = sun_times,
    .moon_times = moon_times,
    .min_dim = min_dim,
    .ui_update_interval_sec = ui_update_interval_sec,
    .display_mode = display_mode,
    .corners = corners,
  };

  cc.corner_id = 0;
  draw_configured_corner(&cc, corners ? corners->tl : NULL, YES_CORNER_DEFAULT_TL);
  cc.corner_id = 1;
  draw_configured_corner(&cc, corners ? corners->tr : NULL, YES_CORNER_DEFAULT_TR);
  cc.corner_id = 2;
  draw_configured_corner(&cc, corners ? corners->bl : NULL, YES_CORNER_DEFAULT_BL);
  cc.corner_id = 3;
  draw_configured_corner(&cc, corners ? corners->br : NULL, YES_CORNER_DEFAULT_BR);
}
#else
void yes_draw_corners(Layer *layer, GContext *ctx,
                      bool debug,
                      bool have_loc,
                      bool have_sun,
                      bool have_moon,
                      bool have_tide,
                      int32_t tide_last_unix,
                      int32_t tide_next_unix,
                      bool tide_next_is_high,
                      int16_t tide_level_x10,
                      bool tide_level_is_ft,
                      bool alt_valid,
                      int32_t alt_m,
                      bool alt_is_ft,
                      bool battery_alert,
                      uint8_t battery_percent,
                      bool have_weather,
                      int16_t weather_temp_c10,
                      uint8_t weather_code,
                      bool weather_is_day,
                      bool weather_is_f,
                      int16_t weather_wind_spd_x10,
                      int16_t weather_wind_dir_deg,
                      int16_t weather_precip_x10,
                      bool weather_precip_is_pct,
                      int16_t weather_uv_x10,
                      int16_t weather_pressure_hpa_x10,
                      bool have_phase,
                      int32_t moon_phase_e6,
                      int ui_update_interval_sec,
                      int display_mode,
                      const GeoLoc *loc,
                      const SunTimes *sun_times,
                      const MoonTimes *moon_times,
                      const YesCornerState *corners) {
  (void)layer; (void)ctx; (void)debug; (void)have_loc; (void)have_sun; (void)have_moon;
  (void)have_tide; (void)tide_last_unix; (void)tide_next_unix; (void)tide_next_is_high; (void)tide_level_x10; (void)tide_level_is_ft;
  (void)alt_valid; (void)alt_m; (void)alt_is_ft;
  (void)battery_alert; (void)battery_percent;
  (void)have_weather; (void)weather_temp_c10; (void)weather_code; (void)weather_is_day; (void)weather_is_f;
  (void)weather_wind_spd_x10; (void)weather_wind_dir_deg; (void)weather_precip_x10; (void)weather_precip_is_pct;
  (void)weather_uv_x10; (void)weather_pressure_hpa_x10;
  (void)have_phase; (void)moon_phase_e6;
  (void)ui_update_interval_sec; (void)display_mode;
  (void)loc; (void)sun_times; (void)moon_times; (void)corners;
}
#endif


