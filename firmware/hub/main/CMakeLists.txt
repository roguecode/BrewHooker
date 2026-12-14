idf_component_register(
    SRCS "main.c" "storage.c" "net.c" "console.c" "js_host.c" "js_sqlite.c" "js_node.c"
    INCLUDE_DIRS "."
    LDFRAGMENTS "linker.lf"
    PRIV_REQUIRES nvs_flash esp_netif esp_wifi esp_event esp_timer esp_psram console fatfs sdmmc esp_driver_sdmmc
                  app_update esp_app_format sqlite3 mbedtls
)

# The hub itself: the TypeScript in src/server and src/shared, with js/ for what the ESP32 does differently, bundled
# into one JavaScript file (js/build.mjs) and embedded in the image. Rebuilt whenever any of it changes.
if(NOT CMAKE_BUILD_EARLY_EXPANSION)
    find_program(NODE node REQUIRED)
    get_filename_component(REPO "${COMPONENT_DIR}/../../.." ABSOLUTE)
    set(APP_JS "${CMAKE_CURRENT_BINARY_DIR}/app.js")
    file(GLOB JS_SOURCES CONFIGURE_DEPENDS
        "${COMPONENT_DIR}/../js/*.ts" "${COMPONENT_DIR}/../js/*.mjs" "${COMPONENT_DIR}/../js/node/*.ts")
    file(GLOB_RECURSE HUB_SOURCES CONFIGURE_DEPENDS "${REPO}/src/server/*.ts" "${REPO}/src/shared/*.ts")
    add_custom_command(
        OUTPUT ${APP_JS}
        COMMAND ${NODE} "${COMPONENT_DIR}/../js/build.mjs" "${APP_JS}"
        DEPENDS ${JS_SOURCES} ${HUB_SOURCES}
        WORKING_DIRECTORY "${REPO}"
        COMMENT "Bundling the hub's JavaScript"
        VERBATIM)
    target_add_binary_data(${COMPONENT_LIB} "${APP_JS}" TEXT)
endif()
