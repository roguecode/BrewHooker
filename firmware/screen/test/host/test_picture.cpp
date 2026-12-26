// A picture held in pieces decodes the same as one held whole, and still fits when the free memory is split up.
// Usage: test_picture [picture.jpg ...] (always tries the logo)
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>
#include <Arduino.h>
EspShim ESP;

#undef _WIN32  // tjpgd.h has its own integer types for it, which clash with <cstdint>'s
#define PROGMEM
#define memcpy_P memcpy
static size_t biggest = SIZE_MAX, freeBytes = SIZE_MAX;  // what malloc gives, at most, at once and in all
static int held = 0;
static void* limited(size_t n) {
  if (n > biggest || n > freeBytes) return nullptr;
  if (freeBytes != SIZE_MAX) freeBytes -= n;
  held++;
  return malloc(n);
}
static void release(void* p) {
  if (p) held--;
  free(p);
}
#define malloc limited
#define free release
#include "../../src/picture.cpp"
#include "../../src/jpeg.cpp"
#include "../../src/logo.h"
#undef malloc
#undef free

static uint64_t hash;
static uint32_t pixels;
static bool collect(int16_t x, int16_t y, uint16_t w, uint16_t h, uint16_t* p) {
  for (uint32_t i = 0; i < (uint32_t)w * h; i++) hash = (hash ^ p[i] ^ ((uint64_t)x << 32) ^ ((uint64_t)y << 48)) * 1099511628211ull;
  pixels += (uint32_t)w * h;
  return true;
}

static int failures = 0;
static void expect(const char* name, const char* what, bool ok) {
  if (!ok) failures++;
  printf("%s %s: %s\n", ok ? "PASS" : "FAIL", name, what);
}

static void test(const char* name, const uint8_t* data, size_t len) {
  hash = pixels = 0;
  int whole = jpeg::draw(data, len, 0, 0, collect);
  uint64_t want = hash;
  uint32_t wantPixels = pixels;
  expect(name, "decodes whole", whole == 0 && wantPixels > 0);

  // Plenty free, but nothing bigger than the decoder's workspace in one block.
  biggest = jpeg::workspace();
  {
    Picture p;
    expect(name, "fits in pieces", p.reserve(len) && p.size() == len);
    size_t at = 0, room;
    while (uint8_t* to = p.at(at, room)) {
      memcpy(to, data + at, room);
      at += room;
    }
    expect(name, "takes exactly its length", at == len);
    std::vector<uint8_t> back(len + 10);
    expect(name, "reads back the same", p.read(0, back.data(), back.size()) == len && !memcmp(back.data(), data, len));
    uint16_t w = 0, h = 0;
    expect(name, "gives its size", jpeg::size(p, w, h) == 0 && w && h);
    hash = pixels = 0;
    expect(name, "decodes the same in pieces", jpeg::draw(p, 0, 0, collect) == 0 && hash == want && pixels == wantPixels);
  }
  freeBytes = len / 2;
  Picture p;
  expect(name, "says when there's no room, and holds nothing", !p.reserve(len) && held == 0 && p.size() == 0);
  freeBytes = biggest = SIZE_MAX;
}

int main(int argc, char** argv) {
  test("logo", LOGO_JPG, sizeof(LOGO_JPG));
  for (int i = 1; i < argc; i++) {
    FILE* f = fopen(argv[i], "rb");
    if (!f) { printf("can't open %s\n", argv[i]); return 2; }
    std::vector<uint8_t> d;
    for (int c; (c = fgetc(f)) != EOF;) d.push_back((uint8_t)c);
    fclose(f);
    test(argv[i], d.data(), d.size());
  }
  expect("all", "memory given back", held == 0);
  printf("%d failure(s)\n", failures);
  return failures ? 1 : 0;
}
