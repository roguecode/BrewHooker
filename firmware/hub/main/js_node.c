#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "esp_random.h"
#include "esp_vfs_fat.h"
#include "js_node.h"
#include "mbedtls/md.h"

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
    if (fstat(fd, &st) != 0 || S_ISDIR(st.st_mode)) {
        int err = S_ISDIR(st.st_mode) ? EISDIR : errno;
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
        if (r <= 0) break;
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

/** rename(from, to): replaces `to` if it's there (as POSIX does; FAT's rename doesn't, so it's removed first) */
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
        } else {
            if (strcmp(from, to) && stat(to, &st) == 0 && !S_ISDIR(st.st_mode)) unlink(to);
            if (rename(from, to) != 0) v = throw_errno(ctx, errno, "rename", from);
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
    JSValue v = unlink(path) == 0 ? JS_UNDEFINED : throw_errno(ctx, errno, "unlink", path);
    JS_FreeCString(ctx, path);
    return v;
}

/** rmdir(path): an empty folder */
static JSValue js_rmdir(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    PATH_ARG(0);
    JSValue v = rmdir(path) == 0 ? JS_UNDEFINED : throw_errno(ctx, errno, "rmdir", path);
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

static const JSCFunctionListEntry FUNCS[] = {
    JS_CFUNC_DEF("hash", 2, js_hash),
    JS_CFUNC_DEF("hmac", 3, js_hmac),
    JS_CFUNC_DEF("random", 1, js_random),
    JS_CFUNC_DEF("stat", 1, js_stat),
    JS_CFUNC_DEF("mkdir", 1, js_mkdir),
    JS_CFUNC_DEF("readdir", 1, js_readdir),
    JS_CFUNC_DEF("readFile", 1, js_read_file),
    JS_CFUNC_DEF("writeFile", 3, js_write_file),
    JS_CFUNC_DEF("rename", 2, js_rename),
    JS_CFUNC_DEF("unlink", 1, js_unlink),
    JS_CFUNC_DEF("rmdir", 1, js_rmdir),
    JS_CFUNC_DEF("statfs", 1, js_statfs),
};

void js_node_install(JSContext *ctx)
{
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, o, FUNCS, sizeof(FUNCS) / sizeof(FUNCS[0]));
    JS_SetPropertyStr(ctx, global, "__node", o);
    JS_FreeValue(ctx, global);
}
