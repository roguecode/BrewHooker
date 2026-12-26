#pragma once
#include <Arduino.h>

// A downloaded picture, held in small pieces. After days of running, the free memory is split up: there can be plenty
// for a picture, but no one block it fits in.
class Picture {
 public:
  Picture() {}
  ~Picture() { clear(); }
  Picture(const Picture&) = delete;
  Picture& operator=(const Picture&) = delete;

  bool reserve(size_t len);  // room for len bytes. False, and nothing held, if there isn't
  void clear();
  size_t size() const { return len; }
  uint8_t* at(size_t pos, size_t& run) const;  // where byte pos is, and how many follow it there. Null past the end
  size_t read(size_t pos, uint8_t* out, size_t n) const;

 private:
  struct Piece;
  Piece* first = nullptr;
  size_t len = 0;
};
