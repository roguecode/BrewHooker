cmake_minimum_required(VERSION 3.16)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)

# ThorVG (pictures for screens) is built without threads, whose tasks each hold a mutex and a condition variable in
# internal RAM. Its build still asks the linker for a pthread library: an empty one, made here.
file(CONFIGURE OUTPUT "${CMAKE_BINARY_DIR}/no-pthread/libpthread.a" CONTENT "!<arch>\n" NEWLINE_STYLE UNIX)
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
# one function around the rest, so the copies add up to several times its 1.4 MB while it compiles (the first start
# after an update). The hub drops that text from the bytecode anyway (main/js_host.c), so here it isn't kept at all.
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

# ESP-Hosted stops the board when its co-processor isn't the chip it was built for. The ESP32-P4-NANO comes with an
# ESP32-C6 or (newer boards) an ESP32-C5, which ESP-Hosted drives alike over the same SDIO: so either is taken for the
# other, in a copy of transport_drv.c made here, which also says which one answered (rh_hosted_chip, for main/c6.c).
idf_component_get_property(hosted espressif__esp_hosted COMPONENT_LIB)
idf_component_get_property(hosted_dir espressif__esp_hosted COMPONENT_DIR)
set(td_src "${hosted_dir}/host/drivers/transport/transport_drv.c")
set(td_out "${CMAKE_BINARY_DIR}/esp_hosted-patched/transport_drv.c")
file(READ "${td_src}" td)
foreach(td_from "static void verify_host_config_for_slave(uint8_t chip_type)\n{" "if (chip_type!=exp_chip_id) {")
    string(FIND "${td}" "${td_from}" td_at)
    if(td_at EQUAL -1)
        message(FATAL_ERROR "ESP-Hosted's co-processor check has changed: check firmware/hub/CMakeLists.txt")
    endif()
endforeach()
string(REPLACE "static void verify_host_config_for_slave(uint8_t chip_type)\n{" "/* RaptHooker (firmware/hub/CMakeLists.txt): an ESP32-C5 or an ESP32-C6, either one. */
#define RH_C5_OR_C6(c) ((c) == ESP_PRIV_FIRMWARE_CHIP_ESP32C5 || (c) == ESP_PRIV_FIRMWARE_CHIP_ESP32C6)
static void verify_host_config_for_slave(uint8_t chip_type)
{" td "${td}")
string(REPLACE "if (chip_type!=exp_chip_id) {" "if (chip_type!=exp_chip_id && !(RH_C5_OR_C6(chip_type) && RH_C5_OR_C6(exp_chip_id))) {" td "${td}")
string(APPEND td "
/* RaptHooker: the co-processor that answered (ESP_PRIV_FIRMWARE_CHIP_*, 0 until it has). */
uint8_t rh_hosted_chip(void) { return (uint8_t)chip_type; }
")
file(WRITE "${td_out}.new" "${td}")
configure_file("${td_out}.new" "${td_out}" COPYONLY)
get_target_property(td_sources ${hosted} SOURCES)
list(TRANSFORM td_sources REPLACE "(^|.*/)host/drivers/transport/transport_drv\\.c$" "${td_out}")
if(NOT "${td_out}" IN_LIST td_sources)
    message(FATAL_ERROR "Couldn't put the patched transport_drv.c in ESP-Hosted's sources (firmware/hub/CMakeLists.txt)")
endif()
set_property(TARGET ${hosted} PROPERTY SOURCES ${td_sources})

# ESP-Hosted gives a call to the co-processor whichever answer is first in its queue, not that call's own: one that came
# after its call gave up waiting goes to the next call, which reads it as its own (the board crashed copying a "station
# info" out of a scan's), and three of them fill the queue, which stops every answer and Wi-Fi event after. In a copy of
# rpc_core.c made here, an answer goes straight to its own call, in that call's slot of the table of calls waiting, or
# is dropped when no call waits for it any more; so does a call's failure to be sent.
set(rc_src "${hosted_dir}/host/drivers/rpc/core/rpc_core.c")
set(rc_out "${CMAKE_BINARY_DIR}/esp_hosted-patched/rpc_core.c")
file(READ "${rc_src}" rc)
function(rc_patch from to)
    string(FIND "${rc}" "${from}" at)
    if(at EQUAL -1)
        message(FATAL_ERROR "ESP-Hosted's RPC answers have changed: check firmware/hub/CMakeLists.txt")
    endif()
    string(REPLACE "${from}" "${to}" out "${rc}")
    set(rc "${out}" PARENT_SCOPE)
endfunction()
# Each call's slot holds its answer.
rc_patch("typedef struct {\n\tuint32_t uid;\n\tvoid * sem;\n} sync_rsp_t;\n"
         "typedef struct {\n\tuint32_t uid;\n\tvoid * sem;\n\tctrl_cmd_t *resp; /* RaptHooker: its answer */\n} sync_rsp_t;\n")
rc_patch("static int post_sync_resp_sem(ctrl_cmd_t *app_resp);\n" "static int post_sync_resp_sem(ctrl_cmd_t *app_resp);

/* RaptHooker (firmware/hub/CMakeLists.txt): an answer into its own call's slot, and the call woken; 0 when no call
 * waits for it any more. ESP-Hosted's own way (a queue every call takes from) is left unused. */
static int rh_hand_over(ctrl_cmd_t *resp)
{
\tint ok = 0;
\t(void)is_sync_resp_sem_available;
\t(void)post_sync_resp_sem;
\tg_h.funcs->_h_lock_mutex(sync_rsp_table_mutex, HOSTED_BLOCK_MAX);
\tfor (int i = 0; i < MAX_SYNC_RPC_TRANSACTIONS; i++) {
\t\tif (resp->uid && sync_rsp_table[i].uid == resp->uid && sync_rsp_table[i].sem && !sync_rsp_table[i].resp) {
\t\t\tsync_rsp_table[i].resp = resp;
\t\t\tg_h.funcs->_h_post_semaphore(sync_rsp_table[i].sem);
\t\t\tok = 1;
\t\t\tbreak;
\t\t}
\t}
\tg_h.funcs->_h_unlock_mutex(sync_rsp_table_mutex);
\treturn ok;
}
")
# An answer from the co-processor.
rc_patch("\t\t\telem.buf = app_resp;\n\t\t\telem.buf_len = sizeof(ctrl_cmd_t);\n\n\t\t\tif (g_h.funcs->_h_queue_item(rpc_rx_q, &elem, HOSTED_BLOCK_MAX)) {\n\t\t\t\tESP_LOGE(TAG, \"RPC Q put fail\");\n\t\t\t\tgoto free_buffers;\n\t\t\t}\n\n\t\t\t/* Call up rx ind to unblock caller */\n\t\t\tif (CALLBACK_AVAILABLE == is_sync_resp_sem_available(app_resp->uid))\n\t\t\t\tpost_sync_resp_sem(app_resp);\n"
         "\t\t\t/* RaptHooker: straight to its own call (rh_hand_over), or dropped */\n\t\t\t(void)elem;\n\t\t\tif (!rh_hand_over(app_resp)) {\n\t\t\t\tESP_LOGW(TAG, \"dropped an answer that came too late [0x%x]\", app_resp->msg_id);\n\t\t\t\tCLEANUP_APP_MSG(app_resp);\n\t\t\t}\n")
# A call that couldn't be sent.
rc_patch("\t\t// same as process_rpc_rx_msg() for failed condition\n\t\tesp_queue_elem_t elem = {0};\n\t\telem.buf = app_resp;\n\t\telem.buf_len = sizeof(ctrl_cmd_t);\n\n\t\tif (g_h.funcs->_h_queue_item(rpc_rx_q, &elem, HOSTED_BLOCK_MAX)) {\n\t\t\tESP_LOGE(TAG, \"RPC Q put fail\");\n\t\t} else if (CALLBACK_AVAILABLE == is_sync_resp_sem_available(app_resp->uid)) {\n\t\t\tESP_LOGV(TAG, \"trigger semaphore to react to failed message uid %ld\", app_resp->uid);\n\t\t\tpost_sync_resp_sem(app_resp);\n\t\t} else {\n\t\t\tESP_LOGE(TAG, \"no sync resp callback to react to failed message uid %ld\", app_resp->uid);\n\t\t}\n"
         "\t\t/* RaptHooker: to its own call (rh_hand_over), which needn't wait for it to time out */\n\t\tapp_resp->uid = app_req->uid;\n\t\tif (!rh_hand_over(app_resp)) {\n\t\t\tESP_LOGE(TAG, \"no sync resp callback to react to failed message uid %ld\", app_resp->uid);\n\t\t\tCLEANUP_APP_MSG(app_resp);\n\t\t}\n")
# Woken with its answer, a call keeps its slot for get_response; one that timed out leaves it, and an answer just too late.
rc_patch("\t\t\tif (sync_rsp_table[i].uid == app_req->uid) {\n\t\t\t\t// clear table entry\n\t\t\t\tsync_rsp_table[i].uid = 0;\n\t\t\t\tsync_rsp_table[i].sem = NULL;\n\t\t\t\tentry_cleared = true;\n\t\t\t\tbreak;\n\t\t\t}\n"
         "\t\t\tif (sync_rsp_table[i].uid == app_req->uid) {\n\t\t\t\t/* RaptHooker: answered, the entry and its answer are get_response's */\n\t\t\t\tif (!ret && sync_rsp_table[i].resp)\n\t\t\t\t\tbreak;\n\t\t\t\t// clear table entry (with an answer that came just too late)\n\t\t\t\tif (sync_rsp_table[i].resp) {\n\t\t\t\t\tCLEANUP_APP_MSG(sync_rsp_table[i].resp);\n\t\t\t\t}\n\t\t\t\tsync_rsp_table[i].resp = NULL;\n\t\t\t\tsync_rsp_table[i].uid = 0;\n\t\t\t\tsync_rsp_table[i].sem = NULL;\n\t\t\t\tentry_cleared = true;\n\t\t\t\tbreak;\n\t\t\t}\n")
# The answer, from the call's slot.
rc_patch("\t/* Fetch response from `esp_queue` */\n\tif (g_h.funcs->_h_dequeue_item(rpc_rx_q, &elem, HOSTED_BLOCK_MAX)) {\n\t\tESP_LOGE(TAG, \"rpc Rx Q Failed to dequeue\");\n\t\treturn NULL;\n\t}\n"
         "\t/* RaptHooker: this call's own answer, from its slot (rh_hand_over) */\n\tvoid *rh_sem = NULL;\n\tg_h.funcs->_h_lock_mutex(sync_rsp_table_mutex, HOSTED_BLOCK_MAX);\n\tfor (int i = 0; i < MAX_SYNC_RPC_TRANSACTIONS; i++) {\n\t\tif (sync_rsp_table[i].uid == app_req->uid) {\n\t\t\telem.buf = sync_rsp_table[i].resp;\n\t\t\telem.buf_len = elem.buf ? sizeof(ctrl_cmd_t) : 0;\n\t\t\trh_sem = sync_rsp_table[i].sem;\n\t\t\tsync_rsp_table[i].resp = NULL;\n\t\t\tsync_rsp_table[i].uid = 0;\n\t\t\tsync_rsp_table[i].sem = NULL;\n\t\t\tbreak;\n\t\t}\n\t}\n\tg_h.funcs->_h_unlock_mutex(sync_rsp_table_mutex);\n\tif (rh_sem)\n\t\tg_h.funcs->_h_destroy_semaphore(rh_sem);\n")
file(WRITE "${rc_out}.new" "${rc}")
configure_file("${rc_out}.new" "${rc_out}" COPYONLY)
get_target_property(rc_sources ${hosted} SOURCES)
list(TRANSFORM rc_sources REPLACE "(^|.*/)host/drivers/rpc/core/rpc_core\\.c$" "${rc_out}")
if(NOT "${rc_out}" IN_LIST rc_sources)
    message(FATAL_ERROR "Couldn't put the patched rpc_core.c in ESP-Hosted's sources (firmware/hub/CMakeLists.txt)")
endif()
set_property(TARGET ${hosted} PROPERTY SOURCES ${rc_sources})
