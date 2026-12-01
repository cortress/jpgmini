/*
 * jpegopt.c – kleine WebAssembly-Schnittstelle zu mozjpeg.
 *
 *  jo_optimize():   verlustfreie Optimierung (wie mozjpeg-jpegtran):
 *                   DCT-Koeffizienten werden unverändert übernommen, nur die
 *                   Entropiekodierung (optimierte Huffman-Tabellen, progressive
 *                   Scans) und die Metadaten ändern sich.
 *  jo_encode_rgba(): verlustbehaftete Neukodierung aus RGBA-Pixeln
 *                   (mozjpeg mit Trellis-Quantisierung).
 *
 * Das Ergebnis liegt in einem globalen Puffer (jo_result_ptr/jo_result_len)
 * bis zum nächsten Aufruf oder jo_free().
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <setjmp.h>
#include <emscripten.h>
#include "jpeglib.h"

#define KEEP_ICC   1
#define KEEP_EXIF  2
#define KEEP_OTHER 4

static unsigned char *g_out = NULL;
static unsigned long g_out_len = 0;
static char g_err[JMSG_LENGTH_MAX];

struct err_mgr {
  struct jpeg_error_mgr pub;
  jmp_buf jb;
};

static void on_error(j_common_ptr cinfo) {
  struct err_mgr *e = (struct err_mgr *)cinfo->err;
  (*cinfo->err->format_message)(cinfo, g_err);
  longjmp(e->jb, 1);
}
static void on_message(j_common_ptr cinfo) { (void)cinfo; }

EMSCRIPTEN_KEEPALIVE void jo_free(void) {
  free(g_out);
  g_out = NULL;
  g_out_len = 0;
}
EMSCRIPTEN_KEEPALIVE unsigned char *jo_result_ptr(void) { return g_out; }
EMSCRIPTEN_KEEPALIVE unsigned long jo_result_len(void) { return g_out_len; }
EMSCRIPTEN_KEEPALIVE const char *jo_error(void) { return g_err; }

static int is_icc(jpeg_saved_marker_ptr m) {
  return m->marker == JPEG_APP0 + 2 && m->data_length >= 12 &&
         memcmp(m->data, "ICC_PROFILE\0", 12) == 0;
}
static int is_exif(jpeg_saved_marker_ptr m) {
  return m->marker == JPEG_APP0 + 1 && m->data_length >= 6 &&
         memcmp(m->data, "Exif\0\0", 6) == 0;
}
static int is_regenerated(jpeg_saved_marker_ptr m) {
  /* JFIF (APP0) und Adobe (APP14) schreibt der Encoder selbst */
  if (m->marker == JPEG_APP0 && m->data_length >= 5 &&
      memcmp(m->data, "JFIF\0", 5) == 0)
    return 1;
  if (m->marker == JPEG_APP0 + 14 && m->data_length >= 5 &&
      memcmp(m->data, "Adobe", 5) == 0)
    return 1;
  return 0;
}

/* Ein Durchlauf der verlustfreien Transkodierung. progressive: 1/0 */
static int transcode_once(const unsigned char *in, unsigned long len,
                          int progressive, int keep,
                          unsigned char **out, unsigned long *out_len) {
  struct jpeg_decompress_struct src;
  struct jpeg_compress_struct dst;
  struct err_mgr jerr_src, jerr_dst;
  volatile int src_ok = 0, dst_ok = 0;
  *out = NULL;
  *out_len = 0;

  src.err = jpeg_std_error(&jerr_src.pub);
  jerr_src.pub.error_exit = on_error;
  jerr_src.pub.output_message = on_message;
  dst.err = jpeg_std_error(&jerr_dst.pub);
  jerr_dst.pub.error_exit = on_error;
  jerr_dst.pub.output_message = on_message;

  if (setjmp(jerr_src.jb) || setjmp(jerr_dst.jb)) {
    if (dst_ok) jpeg_destroy_compress(&dst);
    if (src_ok) jpeg_destroy_decompress(&src);
    free(*out);
    *out = NULL;
    return -1;
  }

  jpeg_create_decompress(&src);
  src_ok = 1;
  jpeg_create_compress(&dst);
  dst_ok = 1;

  jpeg_mem_src(&src, in, len);
  jpeg_save_markers(&src, JPEG_COM, 0xFFFF);
  for (int i = 0; i < 16; i++) jpeg_save_markers(&src, JPEG_APP0 + i, 0xFFFF);
  jpeg_read_header(&src, TRUE);

  jvirt_barray_ptr *coefs = jpeg_read_coefficients(&src);

  jpeg_copy_critical_parameters(&src, &dst);
  /* mozjpeg-Standardprofil ist JCP_MAX_COMPRESSION (progressiv + Scan-Optimierung) */
  dst.optimize_coding = TRUE;
  if (progressive) {
    jpeg_c_set_bool_param(&dst, JBOOLEAN_OPTIMIZE_SCANS, TRUE);
    jpeg_simple_progression(&dst);
  } else {
    jpeg_c_set_bool_param(&dst, JBOOLEAN_OPTIMIZE_SCANS, FALSE);
    dst.num_scans = 0;
    dst.scan_info = NULL;
  }

  jpeg_mem_dest(&dst, out, out_len);
  jpeg_write_coefficients(&dst, coefs);

  for (jpeg_saved_marker_ptr m = src.marker_list; m; m = m->next) {
    if (is_regenerated(m)) continue;
    int want;
    if (is_icc(m)) want = keep & KEEP_ICC;
    else if (is_exif(m)) want = keep & KEEP_EXIF;
    else want = keep & KEEP_OTHER;
    if (want) jpeg_write_marker(&dst, m->marker, m->data, m->data_length);
  }

  jpeg_finish_compress(&dst);
  jpeg_destroy_compress(&dst);
  dst_ok = 0;
  jpeg_finish_decompress(&src);
  jpeg_destroy_decompress(&src);
  src_ok = 0;
  return 0;
}

/*
 * mode: 0 = automatisch (kleinere Variante), 1 = progressiv, 2 = baseline
 * keep: Bitmaske KEEP_ICC | KEEP_EXIF | KEEP_OTHER
 * Rückgabe: Länge des Ergebnisses, oder -1 bei Fehler (jo_error()).
 */
EMSCRIPTEN_KEEPALIVE long jo_optimize(const unsigned char *in, unsigned long len,
                                      int mode, int keep) {
  jo_free();
  g_err[0] = 0;
  unsigned char *best = NULL;
  unsigned long best_len = 0;
  for (int pass = 0; pass < 2; pass++) {
    int progressive = pass == 0;
    if (mode == 1 && !progressive) continue;
    if (mode == 2 && progressive) continue;
    unsigned char *o;
    unsigned long ol;
    if (transcode_once(in, len, progressive, keep, &o, &ol) != 0) {
      free(best);
      return -1;
    }
    if (!best || ol < best_len) {
      free(best);
      best = o;
      best_len = ol;
    } else {
      free(o);
    }
  }
  g_out = best;
  g_out_len = best_len;
  return (long)best_len;
}

/*
 * Verlustbehaftet aus RGBA (8 Bit) kodieren.
 * subsample: 0 = 4:2:0, 1 = 4:4:4
 */
EMSCRIPTEN_KEEPALIVE long jo_encode_rgba(const unsigned char *rgba, int w, int h,
                                         int quality, int subsample,
                                         int progressive) {
  struct jpeg_compress_struct dst;
  struct err_mgr jerr;
  volatile int ok = 0;
  jo_free();
  g_err[0] = 0;

  dst.err = jpeg_std_error(&jerr.pub);
  jerr.pub.error_exit = on_error;
  jerr.pub.output_message = on_message;
  if (setjmp(jerr.jb)) {
    if (ok) jpeg_destroy_compress(&dst);
    jo_free();
    return -1;
  }
  jpeg_create_compress(&dst);
  ok = 1;
  jpeg_mem_dest(&dst, &g_out, &g_out_len);
  dst.image_width = w;
  dst.image_height = h;
  dst.input_components = 4;
  dst.in_color_space = JCS_EXT_RGBA;
  jpeg_set_defaults(&dst);
  jpeg_set_quality(&dst, quality, TRUE);
  dst.optimize_coding = TRUE;
  if (subsample == 1) {
    dst.comp_info[0].h_samp_factor = 1;
    dst.comp_info[0].v_samp_factor = 1;
  } else {
    dst.comp_info[0].h_samp_factor = 2;
    dst.comp_info[0].v_samp_factor = 2;
  }
  if (!progressive) {
    jpeg_c_set_bool_param(&dst, JBOOLEAN_OPTIMIZE_SCANS, FALSE);
    dst.num_scans = 0;
    dst.scan_info = NULL;
  }
  jpeg_start_compress(&dst, TRUE);
  JSAMPROW row;
  while (dst.next_scanline < dst.image_height) {
    row = (JSAMPROW)(rgba + (size_t)dst.next_scanline * w * 4);
    jpeg_write_scanlines(&dst, &row, 1);
  }
  jpeg_finish_compress(&dst);
  jpeg_destroy_compress(&dst);
  return (long)g_out_len;
}

EMSCRIPTEN_KEEPALIVE void *jo_malloc(size_t n) { return malloc(n); }
EMSCRIPTEN_KEEPALIVE void jo_dealloc(void *p) { free(p); }
