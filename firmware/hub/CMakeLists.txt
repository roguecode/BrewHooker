cmake_minimum_required(VERSION 3.16)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)

# Each chip has its own components (main/idf_component.yml), so its own lock file; the ESP32-P4's is dependencies.lock.
if(NOT IDF_TARGET STREQUAL "esp32p4")
    idf_build_set_property(DEPENDENCIES_LOCK "${CMAKE_CURRENT_LIST_DIR}/dependencies.lock.${IDF_TARGET}")
endif()

# ThorVG (pictures for screens) is built without threads, whose tasks each hold a mutex and a condition variable in
# internal RAM. Its build still asks the linker for a pthread library: an empty one, made here.
file(WRITE "${CMAKE_BINARY_DIR}/no-pthread/libpthread.a" "!<arch>\n")
string(APPEND CMAKE_EXE_LINKER_FLAGS " -L${CMAKE_BINARY_DIR}/no-pthread")
project(rapthooker_hub)

# QuickJS passes an int32_t/uint32_t as int * in places (the string iterator's index, for one). int32_t is long on
# this toolchain, so with strict aliasing the compiler can drop those writes: the string iterator never moves on.
idf_component_get_property(quickjs espressif__quickjs-ng COMPONENT_LIB)
target_compile_options(${quickjs} PRIVATE -fno-strict-aliasing)

# QuickJS-NG 0.14 hashes a Map's (and Set's) number keys poorly: a small integer as a double has the low 32 bits zero,
# which the bucket mask keeps, so thousands of keys share one bucket and each Map.set took about 1 ms on the board.
# Every key's hash has its bits mixed before the mask, in a copy of quickjs.c made here (the managed component stays
# as downloaded; later QuickJS-NG hashes with wyhash).
idf_component_get_property(quickjs_dir espressif__quickjs-ng COMPONENT_DIR)
set(qjs_src "${quickjs_dir}/quickjs-ng/quickjs.c")
set(qjs_out "${CMAKE_BINARY_DIR}/quickjs-patched/quickjs.c")
file(READ "${qjs_src}" qjs)
set(qjs_from "static uint32_t map_hash_key(JSContext *ctx, JSValueConst key)\n{")
string(FIND "${qjs}" "${qjs_from}" qjs_at)
if(qjs_at EQUAL -1)
    message(FATAL_ERROR "QuickJS-NG's map_hash_key has changed: check whether its Map hash still needs mixing (firmware/hub/CMakeLists.txt)")
endif()
string(REPLACE "${qjs_from}" "static uint32_t map_hash_key_unmixed(JSContext *ctx, JSValueConst key);

/* RaptHooker (firmware/hub/CMakeLists.txt): the hash with its bits mixed (MurmurHash3's finalizer), so the bucket
   mask, which keeps the low bits, spreads the keys. */
static uint32_t map_hash_key(JSContext *ctx, JSValueConst key)
{
    uint32_t h = map_hash_key_unmixed(ctx, key);
    h ^= h >> 16;
    h *= 0x85ebca6bu;
    h ^= h >> 13;
    h *= 0xc2b2ae35u;
    h ^= h >> 16;
    return h;
}

static uint32_t map_hash_key_unmixed(JSContext *ctx, JSValueConst key)
{" qjs "${qjs}")

# Every function the compiler reads keeps a copy of its own source text (for Function.prototype.toString). The app is
# one function around the rest, so the copies add up to several times its 1.4 MB, more than an ESP32-S3's PSRAM, while
# it compiles. The hub drops that text from the bytecode anyway (main/js_host.c), so here it isn't kept at all.
foreach(qjs_from "js_strndup(ctx, (const char *)ptr, fd->source_len)" "js_strndup(ctx, (const char *)class_start_ptr, ctor_fd->source_len)")
    string(FIND "${qjs}" "${qjs_from}" qjs_at)
    if(qjs_at EQUAL -1)
        message(FATAL_ERROR "QuickJS-NG no longer saves function source as expected: check firmware/hub/CMakeLists.txt")
    endif()
    string(REGEX MATCH "[a-z_]+->source_len" qjs_len "${qjs_from}")
    string(REPLACE "${qjs_from}" "RH_NO_SOURCE(ctx, &${qjs_len})" qjs "${qjs}")
endforeach()
# A function with no text has none at all, as the bytecode without source has: toString() says [native code].
set(qjs_from "    b->source = fd->source;\n    b->source_len = fd->source_len;\n")
string(FIND "${qjs}" "${qjs_from}" qjs_at)
if(qjs_at EQUAL -1)
    message(FATAL_ERROR "QuickJS-NG no longer hands function source over as expected: check firmware/hub/CMakeLists.txt")
endif()
string(REPLACE "${qjs_from}" "    b->source = fd->source_len ? fd->source : NULL;\n    if (!b->source) {\n        js_free(ctx, fd->source);\n        fd->source = NULL;\n    }\n    b->source_len = fd->source_len;\n" qjs "${qjs}")
string(PREPEND qjs "/* RaptHooker (firmware/hub/CMakeLists.txt): no function source text is kept. */
#define RH_NO_SOURCE(ctx, lenp) (*(lenp) = 0, js_strndup((ctx), \"\", 0))
")
file(WRITE "${qjs_out}.new" "${qjs}")
# Only touched when it changes, so it isn't compiled again at every build.
configure_file("${qjs_out}.new" "${qjs_out}" COPYONLY)
get_source_file_property(qjs_options "${qjs_src}" TARGET_DIRECTORY ${quickjs} COMPILE_OPTIONS)
set_source_files_properties("${qjs_out}" TARGET_DIRECTORY ${quickjs} PROPERTIES COMPILE_OPTIONS "${qjs_options}")
get_target_property(qjs_sources ${quickjs} SOURCES)
list(TRANSFORM qjs_sources REPLACE "(^|.*/)quickjs-ng/quickjs\\.c$" "${qjs_out}")
if(NOT "${qjs_out}" IN_LIST qjs_sources)
    message(FATAL_ERROR "Couldn't put the patched quickjs.c in QuickJS-NG's sources (firmware/hub/CMakeLists.txt)")
endif()
set_property(TARGET ${quickjs} PROPERTY SOURCES ${qjs_sources})
