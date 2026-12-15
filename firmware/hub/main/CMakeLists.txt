# What every board builds, and what only the ESP32-P4 board (the Guition JC4880P443C) has: its ESP32-C6 for the radio,
# its screen, pictures for screens (its JPEG encoder) and a USB stick. main/Kconfig.projbuild says which board has what.
set(srcs "main.c" "storage.c" "net.c" "console.c" "js_host.c" "js_sqlite.c" "js_node.c" "js_http.c" "js_fetch.c" "js_ble.c"
         "js_mqtt.c" "js_net.c" "js_ota.c" "js_wifi.c" "flash_job.c" "tz.c" "scrypt.c")
set(requires nvs_flash esp_netif esp_wifi esp_event esp_timer esp_psram console fatfs sdmmc esp_driver_sdmmc
             app_update esp_app_format sqlite3 mbedtls esp_http_server esp_http_client esp-tls lwip bt espressif__mdns
             spi_flash esp_driver_gpio esp_mm json mqtt esp_https_ota esp_rom pthread)
if(IDF_TARGET STREQUAL "esp32p4")
    list(APPEND srcs "c6.c" "usb_drive.c" "pictures.c" "display.c" "ui.c")
    list(APPEND requires espressif__esp_hosted esp_lcd esp_driver_i2c esp_driver_ledc usb espressif__usb_host_msc
                         espressif__thorvg esp_driver_jpeg)
endif()

idf_component_register(
    SRCS ${srcs}
    INCLUDE_DIRS "."
    LDFRAGMENTS "linker.lf"
    PRIV_REQUIRES ${requires}
)

if(NOT CMAKE_BUILD_EARLY_EXPANSION)
    find_program(NODE node REQUIRED)
    get_filename_component(REPO "${COMPONENT_DIR}/../../.." ABSOLUTE)

    # The hub itself: the TypeScript in src/server and src/shared, with js/ for what the ESP32 does differently,
    # bundled into one JavaScript file (js/build.mjs) and embedded in the image. Rebuilt whenever any of it changes.
    set(APP_JS "${CMAKE_CURRENT_BINARY_DIR}/app.js")
    file(GLOB_RECURSE JS_SOURCES CONFIGURE_DEPENDS
        "${COMPONENT_DIR}/../js/*.ts" "${COMPONENT_DIR}/../js/*.mjs")
    list(FILTER JS_SOURCES EXCLUDE REGEX "/node_modules/")
    file(GLOB_RECURSE HUB_SOURCES CONFIGURE_DEPENDS "${REPO}/src/server/*.ts" "${REPO}/src/server/*.json" "${REPO}/src/shared/*.ts")
    file(GLOB SCREEN_FIRMWARE CONFIGURE_DEPENDS "${REPO}/firmware/screen/bin/*.bin")
    list(APPEND HUB_SOURCES "${REPO}/package.json" ${SCREEN_FIRMWARE})
    add_custom_command(
        OUTPUT ${APP_JS}
        COMMAND ${NODE} "${COMPONENT_DIR}/../js/build.mjs" "${APP_JS}"
        DEPENDS ${JS_SOURCES} ${HUB_SOURCES}
        WORKING_DIRECTORY "${REPO}"
        COMMENT "Bundling the hub's JavaScript"
        VERBATIM)
    if(CONFIG_RH_JS_PRECOMPILED)
        # Compiled to bytecode here, by a program built for this computer from the board's own quickjs.c (the copy
        # ../CMakeLists.txt patches), so the board only reads it.
        find_program(HOST_CC NAMES gcc cc clang REQUIRED)
        idf_component_get_property(qjs_dir espressif__quickjs-ng COMPONENT_DIR)
        set(qjs "${qjs_dir}/quickjs-ng")
        set(QJS_COMPILE "${CMAKE_CURRENT_BINARY_DIR}/qjs-compile")
        if(CMAKE_HOST_WIN32)
            string(APPEND QJS_COMPILE ".exe")
        endif()
        set(QJS_PATCHED "${CMAKE_BINARY_DIR}/quickjs-patched/quickjs.c")
        add_custom_command(
            OUTPUT ${QJS_COMPILE}
            COMMAND ${HOST_CC} -O2 -DQUICKJS_NG_BUILD -D_GNU_SOURCE -I${qjs} -o ${QJS_COMPILE}
                    "${COMPONENT_DIR}/../tools/qjs-compile.c" ${QJS_PATCHED} "${qjs}/libregexp.c" "${qjs}/libunicode.c"
                    "${qjs}/dtoa.c" -lm
            DEPENDS "${COMPONENT_DIR}/../tools/qjs-compile.c" ${QJS_PATCHED}
            COMMENT "Building qjs-compile for this computer"
            VERBATIM)
        set(APP_QBC "${CMAKE_CURRENT_BINARY_DIR}/app.qbc")
        add_custom_command(
            OUTPUT ${APP_QBC}
            COMMAND ${QJS_COMPILE} ${APP_JS} ${APP_QBC}
            DEPENDS ${QJS_COMPILE} ${APP_JS}
            COMMENT "Compiling the hub's JavaScript to bytecode"
            VERBATIM)
        target_add_binary_data(${COMPONENT_LIB} "${APP_QBC}" BINARY)
    else()
        target_add_binary_data(${COMPONENT_LIB} "${APP_JS}" TEXT)
    endif()

    # The web app (src/web, built if it hasn't been), packed for main/js_http.c to serve.
    set(WEB_BIN "${CMAKE_CURRENT_BINARY_DIR}/web.bin")
    file(GLOB_RECURSE WEB_SOURCES CONFIGURE_DEPENDS "${REPO}/src/web/dist/*")
    add_custom_command(
        OUTPUT ${WEB_BIN}
        COMMAND ${NODE} "${COMPONENT_DIR}/../js/pack-web.mjs" "${WEB_BIN}"
        DEPENDS ${WEB_SOURCES} "${COMPONENT_DIR}/../js/pack-web.mjs"
        WORKING_DIRECTORY "${REPO}"
        COMMENT "Packing the web app"
        VERBATIM)
    target_add_binary_data(${COMPONENT_LIB} "${WEB_BIN}" BINARY)

    if(IDF_TARGET STREQUAL "esp32p4")
        # The ESP32-C6's firmware (c6/build.py), put on the C6 when it runs an older one (c6.c).
        target_add_binary_data(${COMPONENT_LIB} "${COMPONENT_DIR}/../c6/network_adapter.rhc6" BINARY)

        # The fonts screen pictures are drawn with (pictures.c), as on a Pi.
        foreach(font Inter-Regular Inter-SemiBold Inter-Bold Inter-ExtraBold)
            target_add_binary_data(${COMPONENT_LIB} "${REPO}/src/server/screen/fonts/${font}.ttf" BINARY)
        endforeach()
    endif()
endif()
