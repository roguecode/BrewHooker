#pragma once

#include <stddef.h>
#include <stdint.h>

/**
 * scrypt (RFC 7914), as Node's crypto.scryptSync: the owner PIN is hashed with N 16384, r 8, p 1, which needs
 * 128 * r * N bytes (16 MiB) of working memory, taken from PSRAM. Returns 0, or -1 without the memory.
 */
int scrypt_derive(const uint8_t *pass, size_t pass_len, const uint8_t *salt, size_t salt_len, uint64_t n, uint32_t r,
                  uint32_t p, uint8_t *out, size_t out_len);
