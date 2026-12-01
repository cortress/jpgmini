// jxlenc.cc – kleine WebAssembly-Schnittstelle zu libjxl.
//
//  jx_transcode():  verlustfreie JPEG -> JPEG XL Umwandlung. Die
//                   DCT-Koeffizienten werden übernommen und die Daten zur
//                   bitgenauen Rekonstruktion der Original-JPEG gespeichert.
//  jx_encode_rgb(): verlustbehaftete (oder pixelgenaue) Kodierung aus
//                   RGB-Pixeln (8 Bit, sRGB).
#include <emscripten.h>
#include <jxl/encode.h>
#include <jxl/encode_cxx.h>

#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <vector>

static std::vector<uint8_t> g_out;
static const char* g_err = "";

static bool drain(JxlEncoder* enc) {
  g_out.resize(64 * 1024);
  uint8_t* next = g_out.data();
  size_t avail = g_out.size();
  for (;;) {
    JxlEncoderStatus st = JxlEncoderProcessOutput(enc, &next, &avail);
    if (st == JXL_ENC_SUCCESS) break;
    if (st != JXL_ENC_NEED_MORE_OUTPUT) {
      g_err = "JxlEncoderProcessOutput fehlgeschlagen";
      return false;
    }
    size_t used = next - g_out.data();
    g_out.resize(g_out.size() * 2);
    next = g_out.data() + used;
    avail = g_out.size() - used;
  }
  g_out.resize(next - g_out.data());
  return true;
}

static void set_effort(JxlEncoderFrameSettings* fs, int effort) {
  if (effort < 1) effort = 1;
  if (effort > 10) effort = 10;
  JxlEncoderFrameSettingsSetOption(fs, JXL_ENC_FRAME_SETTING_EFFORT, effort);
}

extern "C" {

EMSCRIPTEN_KEEPALIVE uint8_t* jx_result_ptr() { return g_out.data(); }
EMSCRIPTEN_KEEPALIVE size_t jx_result_len() { return g_out.size(); }
EMSCRIPTEN_KEEPALIVE const char* jx_error() { return g_err; }
EMSCRIPTEN_KEEPALIVE void jx_free() { std::vector<uint8_t>().swap(g_out); }

// Rückgabe: Länge, oder -1 bei Fehler.
EMSCRIPTEN_KEEPALIVE long jx_transcode(const uint8_t* jpeg, size_t len,
                                       int effort) {
  jx_free();
  g_err = "";
  auto enc = JxlEncoderMake(nullptr);
  if (JxlEncoderStoreJPEGMetadata(enc.get(), JXL_TRUE) != JXL_ENC_SUCCESS) {
    g_err = "JxlEncoderStoreJPEGMetadata fehlgeschlagen";
    return -1;
  }
  JxlEncoderFrameSettings* fs = JxlEncoderFrameSettingsCreate(enc.get(), nullptr);
  set_effort(fs, effort);
  JxlEncoderFrameSettingsSetOption(fs, JXL_ENC_FRAME_SETTING_BROTLI_EFFORT, 11);
  if (JxlEncoderAddJPEGFrame(fs, jpeg, len) != JXL_ENC_SUCCESS) {
    g_err = "JPEG konnte nicht verlustfrei übernommen werden";
    return -1;
  }
  JxlEncoderCloseInput(enc.get());
  if (!drain(enc.get())) return -1;
  return (long)g_out.size();
}

// quality: 0..100 (JPEG-ähnliche Skala, wird in Butteraugli-Distanz
// umgerechnet), lossless != 0 => pixelgenau (modular).
EMSCRIPTEN_KEEPALIVE long jx_encode_rgb(const uint8_t* rgb, int w, int h,
                                        float quality, int effort,
                                        int lossless, int progressive) {
  jx_free();
  g_err = "";
  auto enc = JxlEncoderMake(nullptr);
  JxlBasicInfo info;
  JxlEncoderInitBasicInfo(&info);
  info.xsize = w;
  info.ysize = h;
  info.bits_per_sample = 8;
  info.num_color_channels = 3;
  info.uses_original_profile = lossless ? JXL_TRUE : JXL_FALSE;
  if (JxlEncoderSetBasicInfo(enc.get(), &info) != JXL_ENC_SUCCESS) {
    g_err = "JxlEncoderSetBasicInfo fehlgeschlagen";
    return -1;
  }
  JxlColorEncoding ce;
  JxlColorEncodingSetToSRGB(&ce, JXL_FALSE);
  JxlEncoderSetColorEncoding(enc.get(), &ce);

  JxlEncoderFrameSettings* fs = JxlEncoderFrameSettingsCreate(enc.get(), nullptr);
  set_effort(fs, effort);
  if (lossless) {
    JxlEncoderSetFrameLossless(fs, JXL_TRUE);
  } else {
    JxlEncoderSetFrameDistance(fs, JxlEncoderDistanceFromQuality(quality));
  }
  if (progressive) {
    JxlEncoderFrameSettingsSetOption(fs, JXL_ENC_FRAME_SETTING_PROGRESSIVE_DC, 1);
  }
  JxlPixelFormat pf = {3, JXL_TYPE_UINT8, JXL_NATIVE_ENDIAN, 0};
  if (JxlEncoderAddImageFrame(fs, &pf, rgb, (size_t)w * h * 3) !=
      JXL_ENC_SUCCESS) {
    g_err = "JxlEncoderAddImageFrame fehlgeschlagen";
    return -1;
  }
  JxlEncoderCloseInput(enc.get());
  if (!drain(enc.get())) return -1;
  return (long)g_out.size();
}

}  // extern "C"
