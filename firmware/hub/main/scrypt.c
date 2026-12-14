#include <string.h>
#include "esp_heap_caps.h"
#include "mbedtls/pkcs5.h"
#include "scrypt.h"

#define R(a, b) (((a) << (b)) | ((a) >> (32 - (b))))

static void salsa20_8(uint32_t b[16])
{
    uint32_t x[16];
    memcpy(x, b, sizeof(x));
    for (int i = 0; i < 8; i += 2) {
        x[4] ^= R(x[0] + x[12], 7);
        x[8] ^= R(x[4] + x[0], 9);
        x[12] ^= R(x[8] + x[4], 13);
        x[0] ^= R(x[12] + x[8], 18);
        x[9] ^= R(x[5] + x[1], 7);
        x[13] ^= R(x[9] + x[5], 9);
        x[1] ^= R(x[13] + x[9], 13);
        x[5] ^= R(x[1] + x[13], 18);
        x[14] ^= R(x[10] + x[6], 7);
        x[2] ^= R(x[14] + x[10], 9);
        x[6] ^= R(x[2] + x[14], 13);
        x[10] ^= R(x[6] + x[2], 18);
        x[3] ^= R(x[15] + x[11], 7);
        x[7] ^= R(x[3] + x[15], 9);
        x[11] ^= R(x[7] + x[3], 13);
        x[15] ^= R(x[11] + x[7], 18);
        x[1] ^= R(x[0] + x[3], 7);
        x[2] ^= R(x[1] + x[0], 9);
        x[3] ^= R(x[2] + x[1], 13);
        x[0] ^= R(x[3] + x[2], 18);
        x[6] ^= R(x[5] + x[4], 7);
        x[7] ^= R(x[6] + x[5], 9);
        x[4] ^= R(x[7] + x[6], 13);
        x[5] ^= R(x[4] + x[7], 18);
        x[11] ^= R(x[10] + x[9], 7);
        x[8] ^= R(x[11] + x[10], 9);
        x[9] ^= R(x[8] + x[11], 13);
        x[10] ^= R(x[9] + x[8], 18);
        x[12] ^= R(x[15] + x[14], 7);
        x[13] ^= R(x[12] + x[15], 9);
        x[14] ^= R(x[13] + x[12], 13);
        x[15] ^= R(x[14] + x[13], 18);
    }
    for (int i = 0; i < 16; i++) b[i] += x[i];
}

/** BlockMix with Salsa20/8: B (2r blocks of 64 bytes) into Y, even blocks first then odd ones. */
static void block_mix(const uint32_t *b, uint32_t *y, uint32_t r)
{
    uint32_t x[16];
    memcpy(x, &b[(2 * r - 1) * 16], 64);
    for (uint32_t i = 0; i < 2 * r; i++) {
        for (int k = 0; k < 16; k++) x[k] ^= b[i * 16 + k];
        salsa20_8(x);
        memcpy(&y[((i & 1) * r + i / 2) * 16], x, 64);
    }
}

_Static_assert(__BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__, "scrypt's blocks are little-endian words, as this CPU's");

/** ROMix, the memory-hard part. x and y are the working blocks (in internal RAM: they're used all the time). */
static void ro_mix(uint8_t *block, uint32_t r, uint64_t n, uint32_t *v, uint32_t *x, uint32_t *y)
{
    size_t words = 32 * r;
    memcpy(x, block, words * 4);
    // n is a power of two, so the steps go in pairs, x into y and back, with no copying between them.
    for (uint64_t i = 0; i < n; i += 2) {
        memcpy(&v[i * words], x, words * 4);
        block_mix(x, y, r);
        memcpy(&v[(i + 1) * words], y, words * 4);
        block_mix(y, x, r);
    }
    for (uint64_t i = 0; i < n; i += 2) {
        const uint32_t *vj = &v[(x[(2 * r - 1) * 16] & (n - 1)) * words];
        for (size_t k = 0; k < words; k++) x[k] ^= vj[k];
        block_mix(x, y, r);
        vj = &v[(y[(2 * r - 1) * 16] & (n - 1)) * words];
        for (size_t k = 0; k < words; k++) y[k] ^= vj[k];
        block_mix(y, x, r);
    }
    memcpy(block, x, words * 4);
}

int scrypt_derive(const uint8_t *pass, size_t pass_len, const uint8_t *salt, size_t salt_len, uint64_t n, uint32_t r,
                  uint32_t p, uint8_t *out, size_t out_len)
{
    if (n < 2 || (n & (n - 1)) || r == 0 || p == 0) return -1;
    size_t block = 128 * r;
    uint8_t *b = heap_caps_malloc(block * p, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    uint32_t *v = heap_caps_malloc(block * n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    uint32_t *xy = heap_caps_malloc(block * 2, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!xy) xy = heap_caps_malloc(block * 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    int rc = -1;
    if (!b || !v || !xy) goto out;
    if (mbedtls_pkcs5_pbkdf2_hmac_ext(MBEDTLS_MD_SHA256, pass, pass_len, salt, salt_len, 1, block * p, b)) goto out;
    for (uint32_t i = 0; i < p; i++) ro_mix(b + i * block, r, n, v, xy, xy + 32 * r);
    if (mbedtls_pkcs5_pbkdf2_hmac_ext(MBEDTLS_MD_SHA256, pass, pass_len, b, block * p, 1, out_len, out)) goto out;
    rc = 0;
out:
    heap_caps_free(b);
    heap_caps_free(v);
    heap_caps_free(xy);
    return rc;
}
