#pragma once

#include <pebble.h>

typedef struct {
  int32_t lat_e6;
  int32_t lon_e6;
  int32_t tz_offset_min;
  bool valid;
} GeoLoc;

typedef struct {
  bool valid;
  bool always_day;
  bool always_night;
  int sunrise_min; // local minutes since midnight
  int sunset_min;  // local minutes since midnight
} SunTimes;

typedef struct {
  bool valid;
  bool always_up;
  bool always_down;
  int moonrise_min; // local minutes since midnight
  int moonset_min;  // local minutes since midnight
} MoonTimes;

// Display modes (config + rendering)
enum {
  YES_DISPLAY_MODE_NORMAL = 0,
  YES_DISPLAY_MODE_MINIMALISM = 1,
  YES_DISPLAY_MODE_STRICT_MINIMALISM = 2
};

static inline int yes_normalize_display_mode(int mode) {
  if (mode == YES_DISPLAY_MODE_MINIMALISM || mode == YES_DISPLAY_MODE_STRICT_MINIMALISM) {
    return mode;
  }
  return YES_DISPLAY_MODE_NORMAL;
}

// Golden / blue hour visualization
enum {
  YES_TWILIGHT_MODE_NONE = 0,
  YES_TWILIGHT_MODE_LINED = 1,
  YES_TWILIGHT_MODE_FULL = 2
};

static inline int yes_normalize_twilight_mode(int mode) {
  if (mode == YES_TWILIGHT_MODE_LINED || mode == YES_TWILIGHT_MODE_FULL) {
    return mode;
  }
  return YES_TWILIGHT_MODE_NONE;
}

// Corner reading IDs used in KEY_CORNER_* specs ("1,2,3").
enum {
  YES_READ_BT = 1,
  YES_READ_BATTERY = 2,
  YES_READ_STEPS = 3,
  YES_READ_DATE = 4,
  YES_READ_WX_TEMP = 5,
  YES_READ_WX_WIND = 6,
  YES_READ_WX_PRECIP = 7,
  YES_READ_WX_UV = 8,
  YES_READ_WX_PRESSURE = 9,
  YES_READ_TIDE = 10,
  YES_READ_ALT = 11,
  YES_READ_SUN = 12,
  YES_READ_MOON = 13,
  YES_READ_MOON_AGE = 14,
  YES_READ_PLUGIN0 = 20
};

#define YES_PLUGIN_SLOT_COUNT 8
#define YES_PLUGIN_TEXT_LEN 16
#define YES_CORNER_SPEC_LEN 40
#define YES_CORNER_MAX_READINGS 8

#define YES_CORNER_DEFAULT_TL "1,2,3"
#define YES_CORNER_DEFAULT_TR "4"
#define YES_CORNER_DEFAULT_BL "5,6,7,8,9"
#define YES_CORNER_DEFAULT_BR "10,11,12,13,14"

typedef struct {
  char tl[YES_CORNER_SPEC_LEN];
  char tr[YES_CORNER_SPEC_LEN];
  char bl[YES_CORNER_SPEC_LEN];
  char br[YES_CORNER_SPEC_LEN];
  char plugin_text[YES_PLUGIN_SLOT_COUNT][YES_PLUGIN_TEXT_LEN];
} YesCornerState;
