#include <stdbool.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_log.h"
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

#define PIECE_BYTES (1024 * 1024)

/**
 * V, the table ROMix fills and then reads back, in 1 MB pieces of PSRAM (16 MB is rarely free in one piece). When
 * memory is short it keeps only every `skip`th entry and works the others out again when they're read: the same
 * result, more slowly (scrypt's usual trade of memory for time).
 */
typedef struct {
    uint32_t **pieces;
    size_t n_pieces;
    size_t per_piece;
    uint32_t skip;
    size_t words;
} vtable_t;

static void v_free(vtable_t *t)
{
    for (size_t i = 0; i < t->n_pieces; i++) heap_caps_free(t->pieces[i]);
    heap_caps_free(t->pieces);
    t->pieces = NULL;
    t->n_pieces = 0;
}

static bool v_alloc(vtable_t *t, uint64_t n, uint32_t r, uint32_t min_skip)
{
    t->words = 32 * r;
    size_t entry = t->words * 4;
    // Down to 1/1024 of the table (16 KB for the PIN's): an ESP32-S3 has little PSRAM to spare, and slower beats none.
    for (t->skip = min_skip; t->skip <= 1024 && t->skip <= n; t->skip *= 2) {
        size_t kept = n / t->skip;
        t->per_piece = PIECE_BYTES / entry ? PIECE_BYTES / entry : 1;
        size_t count = (kept + t->per_piece - 1) / t->per_piece;
        t->pieces = heap_caps_calloc(count, sizeof(uint32_t *), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!t->pieces) return false;
        t->n_pieces = count;
        bool ok = true;
        for (size_t i = 0; i < count && ok; i++) {
            size_t entries = i + 1 < count ? t->per_piece : kept - i * t->per_piece;
            t->pieces[i] = heap_caps_malloc(entries * entry, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
            ok = t->pieces[i] != NULL;
        }
        if (ok) return true;
        v_free(t);
    }
    return false;
}

static uint32_t *v_slot(const vtable_t *t, uint64_t kept_index)
{
    return t->pieces[kept_index / t->per_piece] + (kept_index % t->per_piece) * t->words;
}

/** V[j]: kept, or worked out again from the entry kept before it (into one of `tmp`'s two blocks). */
static const uint32_t *v_get(const vtable_t *t, uint64_t j, uint32_t r, uint32_t *tmp)
{
    const uint32_t *kept = v_slot(t, j / t->skip);
    uint32_t steps = j % t->skip;
    if (!steps) return kept;
    uint32_t *a = tmp, *b = tmp + t->words;
    memcpy(a, kept, t->words * 4);
    for (uint32_t s = 0; s < steps; s++) {
        block_mix(a, b, r);
        uint32_t *swap = a;
        a = b;
        b = swap;
    }
    return a;
}

/** ROMix, the memory-hard part. work: four blocks (in internal RAM: they're used all the time). */
static void ro_mix(uint8_t *block, uint32_t r, uint64_t n, const vtable_t *t, uint32_t *work)
{
    size_t bytes = t->words * 4;
    uint32_t *x = work, *y = work + t->words, *tmp = work + 2 * t->words;
    memcpy(x, block, bytes);
    for (uint64_t i = 0; i < n; i++) {
        if (i % t->skip == 0) memcpy(v_slot(t, i / t->skip), x, bytes);
        block_mix(x, y, r);
        uint32_t *swap = x;
        x = y;
        y = swap;
    }
    for (uint64_t i = 0; i < n; i++) {
        const uint32_t *vj = v_get(t, x[(2 * r - 1) * 16] & (n - 1), r, tmp);
        for (size_t k = 0; k < t->words; k++) x[k] ^= vj[k];
        block_mix(x, y, r);
        uint32_t *swap = x;
        x = y;
        y = swap;
    }
    memcpy(block, x, bytes);
}

int scrypt_derive_kept(const uint8_t *pass, size_t pass_len, const uint8_t *salt, size_t salt_len, uint64_t n, uint32_t r,
                       uint32_t p, uint8_t *out, size_t out_len, uint32_t min_skip)
{
    if (n < 2 || (n & (n - 1)) || r == 0 || p == 0) return -1;
    size_t block = 128 * r;
    vtable_t v = {0};
    uint8_t *b = heap_caps_malloc(block * p, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    uint32_t *work = heap_caps_malloc(block * 4, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!work) work = heap_caps_malloc(block * 4, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    int rc = -1;
    if (!b || !work || !v_alloc(&v, n, r, min_skip)) goto out;
    if (mbedtls_pkcs5_pbkdf2_hmac_ext(MBEDTLS_MD_SHA256, pass, pass_len, salt, salt_len, 1, block * p, b)) goto out;
    for (uint32_t i = 0; i < p; i++) ro_mix(b + i * block, r, n, &v, work);
    if (mbedtls_pkcs5_pbkdf2_hmac_ext(MBEDTLS_MD_SHA256, pass, pass_len, b, block * p, 1, out_len, out)) goto out;
    if (v.skip > 1) ESP_LOGI("scrypt", "kept 1/%lu of its memory", (unsigned long)v.skip);
    rc = 0;
out:
    v_free(&v);
    heap_caps_free(b);
    heap_caps_free(work);
    return rc;
}


int scrypt_derive(const uint8_t *pass, size_t pass_len, const uint8_t *salt, size_t salt_len, uint64_t n, uint32_t r,
                  uint32_t p, uint8_t *out, size_t out_len)
{
    return scrypt_derive_kept(pass, pass_len, salt, salt_len, n, r, p, out, out_len, 1);
}
