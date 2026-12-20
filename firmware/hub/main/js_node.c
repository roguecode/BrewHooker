#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "board.h"
#include "c6.h"
#include "esp_app_desc.h"
#include "esp_chip_info.h"
#include "esp_flash.h"
#include "esp_psram.h"
#include "esp_idf_version.h"
#include "esp_netif.h"
#include "esp_random.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_vfs_fat.h"
#include "flash_job.h"
#include "factory_reset.h"
#include "log_file.h"
#include "setup.h"
#include "js_node.h"
#include "mbedtls/ecp.h"
#include "mbedtls/md.h"
#include "net.h"
#include "scrypt.h"
#include "sdkconfig.h"
#include "storage.h"
#include "tz.h"
#include "usb_drive.h"

// ---------------------------------------------------------------- errors, like Node's (code, errno, syscall, path)

static JSValue throw_errno(JSContext *ctx, int err, const char *syscall, const char *path)
{
    const char *code = err == ENOENT    ? "ENOENT"
                       : err == EEXIST  ? "EEXIST"
                       : err == ENOTDIR ? "ENOTDIR"
                       : err == EISDIR  ? "EISDIR"
                       : err == ENOTEMPTY ? "ENOTEMPTY"
                       : err == EACCES  ? "EACCES"
                       : err == ENOSPC  ? "ENOSPC"
                       : err == EBUSY   ? "EBUSY"
                       : err == EINVAL  ? "EINVAL"
                                        : "EIO";
    char msg[600];
    snprintf(msg, sizeof(msg), "%s: %s, %s '%s'", code, strerror(err), syscall, path ? path : "");
    JSValue e = JS_NewError(ctx);
    JS_SetPropertyStr(ctx, e, "message", JS_NewString(ctx, msg));
    JS_SetPropertyStr(ctx, e, "code", JS_NewString(ctx, code));
    JS_SetPropertyStr(ctx, e, "errno", JS_NewInt32(ctx, -err));
    JS_SetPropertyStr(ctx, e, "syscall", JS_NewString(ctx, syscall));
    if (path) JS_SetPropertyStr(ctx, e, "path", JS_NewString(ctx, path));
    return JS_Throw(ctx, e);
}

/** The bytes of a string (UTF-8) or a typed array / ArrayBuffer. The caller frees `*str` if it's set. */
static const uint8_t *bytes_of(JSContext *ctx, JSValueConst v, size_t *len, const char **str)
{
    *str = NULL;
    if (JS_IsString(v)) {
        *str = JS_ToCStringLen(ctx, len, v);
        return (const uint8_t *)*str;
    }
    if (JS_IsArrayBuffer(v)) return JS_GetArrayBuffer(ctx, len, v);
    size_t offset, per, all;
    JSValue buf = JS_GetTypedArrayBuffer(ctx, v, &offset, len, &per);
    if (JS_IsException(buf)) return NULL;
    uint8_t *data = JS_GetArrayBuffer(ctx, &all, buf);
    JS_FreeValue(ctx, buf);
    return data ? data + offset : (const uint8_t *)"";
}

// ---------------------------------------------------------------- hashing

static const mbedtls_md_info_t *md_of(JSContext *ctx, JSValueConst name)
{
    const char *n = JS_ToCString(ctx, name);
    if (!n) return NULL;
    mbedtls_md_type_t t = !strcasecmp(n, "sha256") ? MBEDTLS_MD_SHA256
                          : !strcasecmp(n, "sha1") ? MBEDTLS_MD_SHA1
                          : !strcasecmp(n, "md5")  ? MBEDTLS_MD_MD5
                          : !strcasecmp(n, "sha512") ? MBEDTLS_MD_SHA512
                          : !strcasecmp(n, "sha384") ? MBEDTLS_MD_SHA384
                                                   : MBEDTLS_MD_NONE;
    const mbedtls_md_info_t *md = t == MBEDTLS_MD_NONE ? NULL : mbedtls_md_info_from_type(t);
    if (!md) JS_ThrowTypeError(ctx, "Digest method not supported: %s", n);
    JS_FreeCString(ctx, n);
    return md;
}

/** hash(algorithm, ...chunks): the digest of the chunks (strings as UTF-8, or bytes) as a Uint8Array */
static JSValue js_hash(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const mbedtls_md_info_t *md = md_of(ctx, argv[0]);
    if (!md) return JS_EXCEPTION;
    mbedtls_md_context_t c;
    mbedtls_md_init(&c);
    if (mbedtls_md_setup(&c, md, 0) || mbedtls_md_starts(&c)) {
        mbedtls_md_free(&c);
        return JS_ThrowInternalError(ctx, "hash failed");
    }
    for (int i = 1; i < argc; i++) {
        size_t len;
        const char *str;
        const uint8_t *data = bytes_of(ctx, argv[i], &len, &str);
        if (!data) {
            mbedtls_md_free(&c);
            return JS_EXCEPTION;
        }
        mbedtls_md_update(&c, data, len);
        if (str) JS_FreeCString(ctx, str);
    }
    uint8_t out[MBEDTLS_MD_MAX_SIZE];
    mbedtls_md_finish(&c, out);
    mbedtls_md_free(&c);
    return JS_NewUint8ArrayCopy(ctx, out, mbedtls_md_get_size(md));
}

/** hmac(algorithm, key, ...chunks) */
static JSValue js_hmac(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const mbedtls_md_info_t *md = md_of(ctx, argv[0]);
    if (!md) return JS_EXCEPTION;
    size_t key_len;
    const char *key_str;
    const uint8_t *key = bytes_of(ctx, argv[1], &key_len, &key_str);
    if (!key) return JS_EXCEPTION;
    mbedtls_md_context_t c;
    mbedtls_md_init(&c);
    int bad = mbedtls_md_setup(&c, md, 1) || mbedtls_md_hmac_starts(&c, key, key_len);
    if (key_str) JS_FreeCString(ctx, key_str);
    if (bad) {
        mbedtls_md_free(&c);
        return JS_ThrowInternalError(ctx, "hmac failed");
    }
    for (int i = 2; i < argc; i++) {
        size_t len;
        const char *str;
        const uint8_t *data = bytes_of(ctx, argv[i], &len, &str);
        if (!data) {
            mbedtls_md_free(&c);
            return JS_EXCEPTION;
        }
        mbedtls_md_hmac_update(&c, data, len);
        if (str) JS_FreeCString(ctx, str);
    }
    uint8_t out[MBEDTLS_MD_MAX_SIZE];
    mbedtls_md_hmac_finish(&c, out);
    mbedtls_md_free(&c);
    return JS_NewUint8ArrayCopy(ctx, out, mbedtls_md_get_size(md));
}

/** random(n): n random bytes from the hardware generator */
static JSValue js_random(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv);

/** scrypt(password, salt, keylen, N, r, p) */
static JSValue js_scrypt(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    size_t plen, slen;
    const char *pstr, *sstr;
    const uint8_t *pass = bytes_of(ctx, argv[0], &plen, &pstr);
    if (!pass) return JS_EXCEPTION;
    const uint8_t *salt = bytes_of(ctx, argv[1], &slen, &sstr);
    if (!salt) {
        if (pstr) JS_FreeCString(ctx, pstr);
        return JS_EXCEPTION;
    }
    uint32_t keylen = 64, r = 8, p = 1;
    double n = 16384;
    JS_ToUint32(ctx, &keylen, argv[2]);
    if (argc > 3) JS_ToFloat64(ctx, &n, argv[3]);
    if (argc > 4) JS_ToUint32(ctx, &r, argv[4]);
    if (argc > 5) JS_ToUint32(ctx, &p, argv[5]);
    JSValue result = JS_EXCEPTION;
    uint8_t *out = keylen && keylen <= 1024 ? js_malloc(ctx, keylen) : NULL;
    if (!out) {
        JS_ThrowRangeError(ctx, "scrypt: bad key length");
    } else if (scrypt_derive(pass, plen, salt, slen, (uint64_t)n, r, p, out, keylen) != 0) {
        JS_ThrowRangeError(ctx, "scrypt: not enough memory for N=%.0f r=%lu", n, (unsigned long)r);
    } else {
        result = JS_NewUint8ArrayCopy(ctx, out, keylen);
    }
    js_free(ctx, out);
    if (pstr) JS_FreeCString(ctx, pstr);
    if (sstr) JS_FreeCString(ctx, sstr);
    return result;
}

static int rng(void *ctx, unsigned char *out, size_t len)
{
    esp_fill_random(out, len);
    return 0;
}

/** ecKeys(): a new P-256 key pair, { publicKey: 65 bytes (uncompressed point), privateKey: 32 bytes } */
static JSValue js_ec_keys(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    mbedtls_ecp_group grp;
    mbedtls_mpi d;
    mbedtls_ecp_point q;
    mbedtls_ecp_group_init(&grp);
    mbedtls_mpi_init(&d);
    mbedtls_ecp_point_init(&q);
    uint8_t pub[65], priv[32];
    size_t olen = 0;
    int e = mbedtls_ecp_group_load(&grp, MBEDTLS_ECP_DP_SECP256R1);
    if (!e) e = mbedtls_ecp_gen_keypair(&grp, &d, &q, rng, NULL);
    if (!e) e = mbedtls_ecp_point_write_binary(&grp, &q, MBEDTLS_ECP_PF_UNCOMPRESSED, &olen, pub, sizeof(pub));
    if (!e) e = mbedtls_mpi_write_binary(&d, priv, sizeof(priv));
    mbedtls_ecp_group_free(&grp);
    mbedtls_mpi_free(&d);
    mbedtls_ecp_point_free(&q);
    if (e || olen != sizeof(pub)) return JS_ThrowInternalError(ctx, "couldn't make a key pair (%d)", e);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "publicKey", JS_NewUint8ArrayCopy(ctx, pub, sizeof(pub)));
    JS_SetPropertyStr(ctx, o, "privateKey", JS_NewUint8ArrayCopy(ctx, priv, sizeof(priv)));
    return o;
}

/** random(n): n random bytes from the hardware generator */
static JSValue js_random(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    uint32_t n;
    if (JS_ToUint32(ctx, &n, argv[0])) return JS_EXCEPTION;
    if (n > 65536) return JS_ThrowRangeError(ctx, "too many random bytes");
    uint8_t buf[256];
    if (n <= sizeof(buf)) {
        esp_fill_random(buf, n);
        return JS_NewUint8ArrayCopy(ctx, buf, n);
    }
    uint8_t *big = js_malloc(ctx, n);
    if (!big) return JS_EXCEPTION;
    esp_fill_random(big, n);
    JSValue r = JS_NewUint8ArrayCopy(ctx, big, n);
    js_free(ctx, big);
    return r;
}

// ---------------------------------------------------------------- files

#define PATH_ARG(i)                                     \
    const char *path = JS_ToCString(ctx, argv[i]);      \
    if (!path) return JS_EXCEPTION;

/** stat(path): { size, mtimeMs, isDirectory } or null when it isn't there */
static JSValue js_stat(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    PATH_ARG(0);
    struct stat st;
    int r = stat(path, &st);
    int err = errno;
    if (r != 0) {
        JSValue e = err == ENOENT || err == ENOTDIR ? JS_NULL : throw_errno(ctx, err, "stat", path);
        JS_FreeCString(ctx, path);
        return e;
    }
    JS_FreeCString(ctx, path);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "size", JS_NewInt64(ctx, st.st_size));
    JS_SetPropertyStr(ctx, o, "mtimeMs", JS_NewFloat64(ctx, (double)st.st_mtime * 1000.0));
    JS_SetPropertyStr(ctx, o, "isDirectory", JS_NewBool(ctx, S_ISDIR(st.st_mode)));
    return o;
}

/** mkdir(path): false if it was already there */
static JSValue js_mkdir(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    PATH_ARG(0);
    int r = mkdir(path, 0755);
    int err = errno;
    JSValue v = r == 0 ? JS_TRUE : err == EEXIST ? JS_FALSE : throw_errno(ctx, err, "mkdir", path);
    JS_FreeCString(ctx, path);
    return v;
}

/** readdir(path): the names in a folder */
static JSValue js_readdir(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    PATH_ARG(0);
    DIR *d = opendir(path);
    if (!d) {
        JSValue e = throw_errno(ctx, errno, "scandir", path);
        JS_FreeCString(ctx, path);
        return e;
    }
    JS_FreeCString(ctx, path);
    JSValue a = JS_NewArray(ctx);
    uint32_t i = 0;
    struct dirent *e;
    while ((e = readdir(d))) {
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        JS_DefinePropertyValueUint32(ctx, a, i++, JS_NewString(ctx, e->d_name), JS_PROP_C_W_E);
    }
    closedir(d);
    return a;
}

/** readFile(path): its bytes */
static JSValue js_read_file(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    PATH_ARG(0);
    int fd = open(path, O_RDONLY);
    if (fd < 0) {
        JSValue e = throw_errno(ctx, errno, "open", path);
        JS_FreeCString(ctx, path);
        return e;
    }
    struct stat st;
    int err = fstat(fd, &st) != 0 ? errno : S_ISDIR(st.st_mode) ? EISDIR : 0;
    if (err) {
        close(fd);
        JSValue e = throw_errno(ctx, err, "read", path);
        JS_FreeCString(ctx, path);
        return e;
    }
    size_t size = st.st_size;
    uint8_t *buf = js_malloc(ctx, size ? size : 1);
    if (!buf) {
        close(fd);
        JS_FreeCString(ctx, path);
        return JS_EXCEPTION;
    }
    size_t got = 0;
    while (got < size) {
        ssize_t r = read(fd, buf + got, size - got);
        if (r == 0) break;
        // Not part of it: a file read short (the card failing a moment) isn't the file.
        if (r < 0) {
            err = errno;
            close(fd);
            js_free(ctx, buf);
            JSValue e = throw_errno(ctx, err ? err : EIO, "read", path);
            JS_FreeCString(ctx, path);
            return e;
        }
        got += r;
    }
    close(fd);
    JS_FreeCString(ctx, path);
    JSValue v = JS_NewUint8ArrayCopy(ctx, buf, got);
    js_free(ctx, buf);
    return v;
}

/** writeFile(path, data, append): writes (or appends) and syncs, so it's on the card before this returns */
static JSValue js_write_file(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    PATH_ARG(0);
    size_t len;
    const char *str;
    const uint8_t *data = bytes_of(ctx, argv[1], &len, &str);
    if (!data) {
        JS_FreeCString(ctx, path);
        return JS_EXCEPTION;
    }
    bool append = argc > 2 && JS_ToBool(ctx, argv[2]);
    if (!append) storage_clear(path);
    int fd = open(path, O_WRONLY | O_CREAT | (append ? O_APPEND : O_TRUNC), 0644);
    int err = errno;
    bool ok = fd >= 0;
    size_t done = 0;
    while (ok && done < len) {
        ssize_t w = write(fd, data + done, len - done);
        if (w <= 0) {
            err = w < 0 ? errno : ENOSPC;
            ok = false;
        } else {
            done += w;
        }
    }
    if (ok && fsync(fd) != 0) {
        err = errno;
        ok = false;
    }
    if (fd >= 0) close(fd);
    if (str) JS_FreeCString(ctx, str);
    JSValue v = ok ? JS_UNDEFINED : throw_errno(ctx, err, "write", path);
    JS_FreeCString(ctx, path);
    return v;
}

/** rename(from, to): replaces `to` if it's there, as POSIX does, and keeps it whole through a power cut (storage.c) */
static JSValue js_rename(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *from = JS_ToCString(ctx, argv[0]);
    const char *to = JS_ToCString(ctx, argv[1]);
    JSValue v = JS_UNDEFINED;
    if (!from || !to) {
        v = JS_EXCEPTION;
    } else {
        struct stat st;
        if (stat(from, &st) != 0) {
            v = throw_errno(ctx, errno, "rename", from);
        } else if (storage_replace(from, to) != 0) {
            v = throw_errno(ctx, errno, "rename", from);
        }
    }
    if (from) JS_FreeCString(ctx, from);
    if (to) JS_FreeCString(ctx, to);
    return v;
}

/** unlink(path) */
static JSValue js_unlink(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    PATH_ARG(0);
    JSValue v = storage_unlink(path) == 0 ? JS_UNDEFINED : throw_errno(ctx, errno, "unlink", path);
    JS_FreeCString(ctx, path);
    return v;
}

/** rmdir(path): an empty folder */
static JSValue js_rmdir(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    PATH_ARG(0);
    JSValue v = storage_rmdir(path) == 0 ? JS_UNDEFINED : throw_errno(ctx, errno, "rmdir", path);
    JS_FreeCString(ctx, path);
    return v;
}

/** statfs(path): { bsize, blocks, bavail } of the card */
static JSValue js_statfs(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    uint64_t total = 0, free_bytes = 0;
    if (esp_vfs_fat_info("/sd", &total, &free_bytes) != ESP_OK) return throw_errno(ctx, EIO, "statfs", "/sd");
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "bsize", JS_NewInt32(ctx, 4096));
    JS_SetPropertyStr(ctx, o, "blocks", JS_NewInt64(ctx, total / 4096));
    JS_SetPropertyStr(ctx, o, "bavail", JS_NewInt64(ctx, free_bytes / 4096));
    JS_SetPropertyStr(ctx, o, "bfree", JS_NewInt64(ctx, free_bytes / 4096));
    return o;
}

// ---------------------------------------------------------------- file descriptors, for streams

/** open(path, flags): 'r', 'r+', 'w', 'wx', 'a' as Node's; returns a descriptor */
static JSValue js_open(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    PATH_ARG(0);
    const char *flags = argc > 1 ? JS_ToCString(ctx, argv[1]) : NULL;
    const char *f = flags ? flags : "r";
    int o = !strcmp(f, "r")    ? O_RDONLY
            : !strcmp(f, "r+") ? O_RDWR
            : !strcmp(f, "w")  ? O_WRONLY | O_CREAT | O_TRUNC
            : !strcmp(f, "wx") ? O_WRONLY | O_CREAT | O_EXCL
            : !strcmp(f, "a")  ? O_WRONLY | O_CREAT | O_APPEND
                               : O_RDONLY;
    if (o & O_TRUNC) storage_clear(path);
    int fd = open(path, o, 0644);
    usb_drive_opened(path, fd);
    JSValue v = fd >= 0 ? JS_NewInt32(ctx, fd) : throw_errno(ctx, errno, "open", path);
    if (flags) JS_FreeCString(ctx, flags);
    JS_FreeCString(ctx, path);
    return v;
}

/** read(fd, length, position?): up to `length` bytes (fewer at the end of the file) */
static JSValue js_fd_read(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    int32_t fd;
    uint32_t len;
    if (JS_ToInt32(ctx, &fd, argv[0]) || JS_ToUint32(ctx, &len, argv[1])) return JS_EXCEPTION;
    double pos = -1;
    if (argc > 2 && JS_IsNumber(argv[2])) JS_ToFloat64(ctx, &pos, argv[2]);
    // Never past the end: FatFs grows a file opened for writing when a read seeks beyond it.
    if (pos >= 0) {
        struct stat st;
        if (fstat(fd, &st) == 0 && pos + len > st.st_size) len = pos >= st.st_size ? 0 : (uint32_t)(st.st_size - pos);
    }
    uint8_t *buf = js_malloc(ctx, len ? len : 1);
    if (!buf) return JS_EXCEPTION;
    ssize_t n = len == 0 ? 0 : pos >= 0 ? pread(fd, buf, len, (off_t)pos) : read(fd, buf, len);
    if (n < 0) {
        js_free(ctx, buf);
        return throw_errno(ctx, errno, "read", NULL);
    }
    JSValue v = JS_NewUint8ArrayCopy(ctx, buf, n);
    js_free(ctx, buf);
    return v;
}

/** write(fd, data, position?): the bytes written */
static JSValue js_fd_write(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    int32_t fd;
    if (JS_ToInt32(ctx, &fd, argv[0])) return JS_EXCEPTION;
    size_t len;
    const char *str;
    const uint8_t *data = bytes_of(ctx, argv[1], &len, &str);
    if (!data) return JS_EXCEPTION;
    double pos = -1;
    if (argc > 2 && JS_IsNumber(argv[2])) JS_ToFloat64(ctx, &pos, argv[2]);
    size_t done = 0;
    int err = 0;
    while (done < len) {
        ssize_t w = pos >= 0 ? pwrite(fd, data + done, len - done, (off_t)(pos + done)) : write(fd, data + done, len - done);
        if (w <= 0) {
            err = w < 0 ? errno : ENOSPC;
            break;
        }
        done += w;
    }
    if (str) JS_FreeCString(ctx, str);
    return err ? throw_errno(ctx, err, "write", NULL) : JS_NewInt64(ctx, done);
}

static JSValue js_fd_close(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    int32_t fd;
    if (JS_ToInt32(ctx, &fd, argv[0])) return JS_EXCEPTION;
    usb_drive_closed(fd);
    return close(fd) == 0 ? JS_UNDEFINED : throw_errno(ctx, errno, "close", NULL);
}

static JSValue js_fd_sync(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    int32_t fd;
    if (JS_ToInt32(ctx, &fd, argv[0])) return JS_EXCEPTION;
    return fsync(fd) == 0 ? JS_UNDEFINED : throw_errno(ctx, errno, "fsync", NULL);
}

// ---------------------------------------------------------------- the network and the board

/** interfaces(): os.networkInterfaces()'s shape, with Wi-Fi as wlan0 and Ethernet as eth0 (as on a Pi) */
static JSValue js_interfaces(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    JSValue out = JS_NewObject(ctx);
    esp_netif_t *n = NULL;
    while ((n = esp_netif_next_unsafe(n))) {
        if (!esp_netif_is_netif_up(n)) continue;
        const char *key = esp_netif_get_ifkey(n);
        const char *name = !strncmp(key, "WIFI_STA", 8) ? "wlan0" : !strncmp(key, "ETH", 3) ? "eth0" : !strncmp(key, "WIFI_AP", 7) ? "ap0" : key;
        uint8_t mac[6] = {0};
        esp_netif_get_mac(n, mac);
        char macs[18];
        snprintf(macs, sizeof(macs), "%02x:%02x:%02x:%02x:%02x:%02x", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
        JSValue list = JS_NewArray(ctx);
        uint32_t i = 0;
        esp_netif_ip_info_t ip;
        if (esp_netif_get_ip_info(n, &ip) == ESP_OK && ip.ip.addr) {
            char a[16], m[16];
            snprintf(a, sizeof(a), IPSTR, IP2STR(&ip.ip));
            snprintf(m, sizeof(m), IPSTR, IP2STR(&ip.netmask));
            JSValue e = JS_NewObject(ctx);
            JS_SetPropertyStr(ctx, e, "address", JS_NewString(ctx, a));
            JS_SetPropertyStr(ctx, e, "netmask", JS_NewString(ctx, m));
            JS_SetPropertyStr(ctx, e, "family", JS_NewString(ctx, "IPv4"));
            JS_SetPropertyStr(ctx, e, "mac", JS_NewString(ctx, macs));
            JS_SetPropertyStr(ctx, e, "internal", JS_FALSE);
            JS_DefinePropertyValueUint32(ctx, list, i++, e, JS_PROP_C_W_E);
        }
#if CONFIG_LWIP_IPV6
        esp_ip6_addr_t v6[CONFIG_LWIP_IPV6_NUM_ADDRESSES];
        int count = esp_netif_get_all_ip6(n, v6);
        for (int k = 0; k < count; k++) {
            char a[48];
            snprintf(a, sizeof(a), IPV6STR, IPV62STR(v6[k]));
            JSValue e = JS_NewObject(ctx);
            JS_SetPropertyStr(ctx, e, "address", JS_NewString(ctx, a));
            JS_SetPropertyStr(ctx, e, "netmask", JS_NewString(ctx, "ffff:ffff:ffff:ffff::"));
            JS_SetPropertyStr(ctx, e, "family", JS_NewString(ctx, "IPv6"));
            JS_SetPropertyStr(ctx, e, "mac", JS_NewString(ctx, macs));
            JS_SetPropertyStr(ctx, e, "internal", JS_FALSE);
            JS_DefinePropertyValueUint32(ctx, list, i++, e, JS_PROP_C_W_E);
        }
#endif
        JS_SetPropertyStr(ctx, out, name, list);
    }
    return out;
}

static JSValue js_hostname(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *h = NULL;
    esp_netif_t *sta = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
    if (sta) esp_netif_get_hostname(sta, &h);
    return JS_NewString(ctx, h && h[0] ? h : "rapthooker");
}

static void restart_later(void *arg) { esp_restart(); }

/** restart(): restarts the board a moment from now (so whatever answered the request gets out first) */
static JSValue js_restart(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    static esp_timer_handle_t t;
    if (!t) {
        const esp_timer_create_args_t a = {.callback = restart_later, .name = "restart"};
        if (esp_timer_create(&a, &t) != ESP_OK) esp_restart();
    }
    esp_timer_start_once(t, 500 * 1000);
    return JS_UNDEFINED;
}

/** board(): what the hub runs on, for os and the diagnostics */
static JSValue js_board(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    esp_chip_info_t chip;
    esp_chip_info(&chip);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "id", JS_NewString(ctx, BOARD_ID));
    JS_SetPropertyStr(ctx, o, "name", JS_NewString(ctx, BOARD_NAME));
    JS_SetPropertyStr(ctx, o, "chip", JS_NewString(ctx, CONFIG_IDF_TARGET));
    JS_SetPropertyStr(ctx, o, "revision", JS_NewInt32(ctx, chip.revision));
    JS_SetPropertyStr(ctx, o, "cores", JS_NewInt32(ctx, chip.cores));
    JS_SetPropertyStr(ctx, o, "mhz", JS_NewInt32(ctx, CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ));
    JS_SetPropertyStr(ctx, o, "idf", JS_NewString(ctx, esp_get_idf_version()));
    JS_SetPropertyStr(ctx, o, "firmware", JS_NewString(ctx, esp_app_get_description()->version));
    JS_SetPropertyStr(ctx, o, "psramBytes", JS_NewInt64(ctx, esp_psram_get_size()));
    uint32_t flash = 0;
    esp_flash_get_size(NULL, &flash);
    JS_SetPropertyStr(ctx, o, "flashBytes", JS_NewInt64(ctx, flash));
    JS_SetPropertyStr(ctx, o, "radioFirmware", JS_NewString(ctx, net_radio_firmware()));
    JS_SetPropertyStr(ctx, o, "radioChip", JS_NewString(ctx, c6_chip_name()));
    return o;
}

/** networkName(): the name the hub wants on the network and the one it has ("" before it's on the network). */
static JSValue js_network_name(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    char want[48];
    net_get_name(want, sizeof(want));
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "want", JS_NewString(ctx, want));
    JS_SetPropertyStr(ctx, o, "asked", JS_NewString(ctx, net_asked_name()));
    JS_SetPropertyStr(ctx, o, "has", JS_NewString(ctx, net_current_name()));
    return o;
}

/** started(): why the board started, whether nobody asked for it, and the last crash's summary (or null). */
static JSValue js_started(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    bool unexpected;
    const char *crash;
    const char *reason = log_file_started_after(&unexpected, &crash);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "reason", JS_NewString(ctx, reason));
    JS_SetPropertyStr(ctx, o, "unexpected", JS_NewBool(ctx, unexpected));
    JS_SetPropertyStr(ctx, o, "crash", crash[0] ? JS_NewString(ctx, crash) : JS_NULL);
    return o;
}

/** setNetworkName(name): saved for the next start; throws for a name that isn't one. */
static esp_err_t set_name_job(void *arg) { return net_set_name(arg); }

static JSValue js_set_network_name(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *name = argc > 0 ? JS_ToCString(ctx, argv[0]) : NULL;
    if (!name) return JS_ThrowTypeError(ctx, "setNetworkName(name)");
    // NVS writes the flash: not from this task's stack (PSRAM).
    esp_err_t e = flash_job(set_name_job, (void *)name);
    JS_FreeCString(ctx, name);
    if (e == ESP_ERR_INVALID_ARG) return JS_ThrowRangeError(ctx, "Use lower-case letters, digits and hyphens (up to 40)");
    if (e != ESP_OK) return JS_ThrowInternalError(ctx, "Couldn't save the name: %s", esp_err_to_name(e));
    return JS_UNDEFINED;
}

/** timeZone(): the time zone saved ("Europe/Berlin"), or "" (the hub runs on UTC). */
static JSValue js_time_zone(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    return JS_NewString(ctx, tz_name());
}

/** factoryReset(): everything on the card and every setting goes at the restart, a second from now. */
static JSValue js_factory_reset(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    esp_err_t e = factory_reset_request();
    if (e != ESP_OK) return JS_ThrowInternalError(ctx, "Couldn't start the factory reset: %s", esp_err_to_name(e));
    return JS_UNDEFINED;
}

/** takeSetup(): the hub's name and units chosen when it was set up, once (null when there's nothing new). */
static JSValue js_take_setup(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    char name[48];
    bool units, plato, fahrenheit;
    if (!setup_take(name, sizeof(name), &units, &plato, &fahrenheit)) return JS_NULL;
    JSValue o = JS_NewObject(ctx);
    if (name[0]) JS_SetPropertyStr(ctx, o, "name", JS_NewString(ctx, name));
    if (units) {
        JSValue u = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, u, "gravity", JS_NewString(ctx, plato ? "plato" : "sg"));
        JS_SetPropertyStr(ctx, u, "temperature", JS_NewString(ctx, fahrenheit ? "F" : "C"));
        JS_SetPropertyStr(ctx, o, "units", u);
    }
    return o;
}

/** setTimeZone(name, rule): saved, and local time from now on; rule is its POSIX TZ ("CET-1CEST,M3.5.0,M10.5.0/3"). */
static JSValue js_set_time_zone(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *name = argc > 1 ? JS_ToCString(ctx, argv[0]) : NULL;
    const char *rule = name ? JS_ToCString(ctx, argv[1]) : NULL;
    esp_err_t e = name && rule ? tz_set(name, rule) : ESP_ERR_INVALID_ARG;
    JS_FreeCString(ctx, name);
    JS_FreeCString(ctx, rule);
    if (e == ESP_ERR_INVALID_ARG) return JS_ThrowTypeError(ctx, "setTimeZone(name, rule)");
    if (e != ESP_OK) return JS_ThrowInternalError(ctx, "Couldn't save the time zone: %s", esp_err_to_name(e));
    return JS_UNDEFINED;
}

static const JSCFunctionListEntry FUNCS[] = {
    JS_CFUNC_DEF("hash", 2, js_hash),
    JS_CFUNC_DEF("hmac", 3, js_hmac),
    JS_CFUNC_DEF("random", 1, js_random),
    JS_CFUNC_DEF("scrypt", 6, js_scrypt),
    JS_CFUNC_DEF("ecKeys", 0, js_ec_keys),
    JS_CFUNC_DEF("stat", 1, js_stat),
    JS_CFUNC_DEF("mkdir", 1, js_mkdir),
    JS_CFUNC_DEF("readdir", 1, js_readdir),
    JS_CFUNC_DEF("readFile", 1, js_read_file),
    JS_CFUNC_DEF("writeFile", 3, js_write_file),
    JS_CFUNC_DEF("rename", 2, js_rename),
    JS_CFUNC_DEF("unlink", 1, js_unlink),
    JS_CFUNC_DEF("rmdir", 1, js_rmdir),
    JS_CFUNC_DEF("statfs", 1, js_statfs),
    JS_CFUNC_DEF("open", 2, js_open),
    JS_CFUNC_DEF("read", 3, js_fd_read),
    JS_CFUNC_DEF("write", 3, js_fd_write),
    JS_CFUNC_DEF("close", 1, js_fd_close),
    JS_CFUNC_DEF("fsync", 1, js_fd_sync),
    JS_CFUNC_DEF("interfaces", 0, js_interfaces),
    JS_CFUNC_DEF("hostname", 0, js_hostname),
    JS_CFUNC_DEF("restart", 0, js_restart),
    JS_CFUNC_DEF("board", 0, js_board),
    JS_CFUNC_DEF("started", 0, js_started),
    JS_CFUNC_DEF("networkName", 0, js_network_name),
    JS_CFUNC_DEF("setNetworkName", 1, js_set_network_name),
    JS_CFUNC_DEF("timeZone", 0, js_time_zone),
    JS_CFUNC_DEF("setTimeZone", 2, js_set_time_zone),
    JS_CFUNC_DEF("factoryReset", 0, js_factory_reset),
    JS_CFUNC_DEF("takeSetup", 0, js_take_setup),
};

void js_node_install(JSContext *ctx)
{
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, o, FUNCS, sizeof(FUNCS) / sizeof(FUNCS[0]));
    JS_SetPropertyStr(ctx, global, "__node", o);
    JS_FreeValue(ctx, global);
}
