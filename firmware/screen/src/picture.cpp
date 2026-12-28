#include "picture.h"

static const size_t PIECE = 1020;  // 1 KB with the pointer to the next

struct Picture::Piece {
  Piece* next;
  uint8_t data[PIECE];
};

bool Picture::reserve(size_t want) {
  clear();
  Piece** end = &first;
  for (size_t have = 0; have < want; have += PIECE) {
    Piece* p = (Piece*)malloc(sizeof(Piece));
    if (!p) {
      clear();
      return false;
    }
    p->next = nullptr;
    *end = p;
    end = &p->next;
  }
  len = want;
  return true;
}

void Picture::clear() {
  while (first) {
    Piece* next = first->next;
    free(first);
    first = next;
  }
  len = 0;
}

uint8_t* Picture::at(size_t pos, size_t& run) const {
  run = 0;
  if (pos >= len) return nullptr;
  Piece* p = first;
  size_t in = pos;
  for (; in >= PIECE; in -= PIECE) p = p->next;
  run = min(PIECE - in, len - pos);
  return p->data + in;
}

size_t Picture::read(size_t pos, uint8_t* out, size_t n) const {
  size_t done = 0, run;
  while (done < n) {
    const uint8_t* from = at(pos + done, run);
    if (!from) break;
    run = min(run, n - done);
    memcpy(out + done, from, run);
    done += run;
  }
  return done;
}
