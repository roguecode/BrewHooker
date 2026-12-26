#pragma once
#include <Arduino.h>

#include "picture.h"

// A thin wrapper over ChaN's TJpgDec (src/tjpgd), for a downloaded picture or one in flash.
namespace jpeg {

typedef bool (*Output)(int16_t x, int16_t y, uint16_t w, uint16_t h, uint16_t* pixels);

// What decoding takes, in one block.
size_t workspace();

// 0 when it worked, otherwise TJpgDec's JRESULT (or -1 for no memory).
int size(const Picture& picture, uint16_t& w, uint16_t& h);
int draw(const Picture& picture, int16_t x, int16_t y, Output out);
int draw(const uint8_t* data, size_t len, int16_t x, int16_t y, Output out);

}  // namespace jpeg
