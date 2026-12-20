#pragma once

#include <stddef.h>
#include <stdint.h>

/**
 * scrypt (RFC 7914), as Node's crypto.scryptSync: the owner PIN is hashed with N 16384, r 8, p 1, which needs
 * 128 * r * N bytes (16 MiB) of working memory, taken from PSRAM in 1 MB pieces. When there isn't that much, it keeps
 * a half, a quarter... of it and works the rest out again: the same result, more slowly. Returns 0, or -1.
 */
int scrypt_derive(const uint8_t *pass, size_t pass_len, const uint8_t *salt, size_t salt_len, uint64_t n, uint32_t r,
                  uint32_t p, uint8_t *out, size_t out_len);

/** scrypt_derive keeping at most 1/min_skip of the memory (a power of two): for checking that path. */
int scrypt_derive_kept(const uint8_t *pass, size_t pass_len, const uint8_t *salt, size_t salt_len, uint64_t n, uint32_t r,
                       uint32_t p, uint8_t *out, size_t out_len, uint32_t min_skip);
