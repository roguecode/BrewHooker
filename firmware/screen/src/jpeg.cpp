#include "jpeg.h"

#include "tjpgd/tjpgd.h"

struct Source {
  const Picture* picture;  // or, without one, `flash`
  const uint8_t* flash;
  size_t len;
  size_t pos;
  int16_t x, y;
  jpeg::Output out;
};

static size_t input(JDEC* jd, uint8_t* buf, size_t n) {
  Source* s = (Source*)jd->device;
  n = min(n, s->len - s->pos);
  if (buf && s->picture) s->picture->read(s->pos, buf, n);
  else if (buf) memcpy_P(buf, s->flash + s->pos, n);
  s->pos += n;
  return n;
}

static int output(JDEC* jd, void* bitmap, JRECT* r) {
  Source* s = (Source*)jd->device;
  return s->out(r->left + s->x, r->top + s->y, r->right + 1 - r->left, r->bottom + 1 - r->top, (uint16_t*)bitmap);
}

static int run(Source s, uint16_t* w, uint16_t* h) {
  void* work = malloc(TJPGD_WORKSPACE_SIZE);
  if (!work) return -1;
  JDEC jd;
  jd.swap = 1;  // TFT_eSPI wants the bytes of each pixel swapped
  JRESULT r = jd_prepare(&jd, input, work, TJPGD_WORKSPACE_SIZE, &s);
  if (r == JDR_OK) {
    if (w) *w = jd.width;
    if (h) *h = jd.height;
    if (s.out) r = jd_decomp(&jd, output, 0);
  }
  free(work);
  return r;
}

size_t jpeg::workspace() { return TJPGD_WORKSPACE_SIZE; }

int jpeg::size(const Picture& picture, uint16_t& w, uint16_t& h) {
  return run({&picture, nullptr, picture.size(), 0, 0, 0, nullptr}, &w, &h);
}

int jpeg::draw(const Picture& picture, int16_t x, int16_t y, Output out) {
  return run({&picture, nullptr, picture.size(), 0, x, y, out}, nullptr, nullptr);
}

int jpeg::draw(const uint8_t* data, size_t len, int16_t x, int16_t y, Output out) {
  return run({nullptr, data, len, 0, x, y, out}, nullptr, nullptr);
}
