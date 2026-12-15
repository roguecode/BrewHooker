/*
 * Compiles the bundled hub (js/build.mjs's app.js) to QuickJS bytecode on the computer building the firmware, for
 * boards with too little PSRAM to compile it themselves (an ESP32-S3: main/Kconfig.projbuild, RH_JS_PRECOMPILED).
 * Built from the same quickjs.c as the board's engine (firmware/hub/CMakeLists.txt patches it), so the board reads
 * the bytecode as if it had compiled it. The bytecode doesn't depend on the computer: no pointers, little-endian.
 *
 *   qjs-compile app.js app.qbc
 */
#include <stdio.h>
#include <stdlib.h>
#include "quickjs.h"

int main(int argc, char **argv)
{
    if (argc != 3) {
        fprintf(stderr, "usage: qjs-compile app.js app.qbc\n");
        return 2;
    }
    FILE *f = fopen(argv[1], "rb");
    if (!f) {
        perror(argv[1]);
        return 1;
    }
    fseek(f, 0, SEEK_END);
    long len = ftell(f);
    fseek(f, 0, SEEK_SET);
    // JS_Eval wants the source NUL-terminated.
    char *src = malloc((size_t)len + 1);
    if (!src || fread(src, 1, (size_t)len, f) != (size_t)len) {
        fprintf(stderr, "couldn't read %s\n", argv[1]);
        return 1;
    }
    src[len] = 0;
    fclose(f);

    JSRuntime *rt = JS_NewRuntime();
    JSContext *ctx = JS_NewContext(rt);
    // The name the board's stack traces show (main/js_host.c compiles it as "app.js" too).
    JSValue fn = JS_Eval(ctx, src, (size_t)len, "app.js", JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY);
    if (JS_IsException(fn)) {
        JSValue e = JS_GetException(ctx);
        const char *text = JS_ToCString(ctx, e);
        fprintf(stderr, "%s: %s\n", argv[1], text ? text : "doesn't compile");
        return 1;
    }
    size_t size = 0;
    uint8_t *bc = JS_WriteObject(ctx, &size, fn, JS_WRITE_OBJ_BYTECODE | JS_WRITE_OBJ_STRIP_SOURCE);
    if (!bc) {
        fprintf(stderr, "couldn't write the bytecode\n");
        return 1;
    }
    FILE *out = fopen(argv[2], "wb");
    if (!out || fwrite(bc, 1, size, out) != size || fclose(out) != 0) {
        perror(argv[2]);
        return 1;
    }
    printf("%s: %ld bytes of JavaScript, %zu bytes of bytecode\n", argv[2], len, size);
    js_free(ctx, bc);
    JS_FreeValue(ctx, fn);
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    free(src);
    return 0;
}
