idf_component_register(
    SRCS "main.c" "storage.c" "net.c" "c6.c" "console.c" "js_host.c" "js_sqlite.c" "js_node.c" "js_http.c" "js_fetch.c" "js_ble.c" "js_mqtt.c" "js_net.c" "js_ota.c" "js_wifi.c" "flash_job.c" "tz.c" "usb_drive.c" "usb_serial.c" "pictures.c" "display.c" "ui.c" "ui_theme.c" "ui_chart.c" "ui_card.c" "ui_pager.c" "ui_views.c" "ui_sheet.c" "ui_wifi.c" "ui_setup.c" "ui_shot.c" "lv_mem_psram.c" "log_file.c" "factory_reset.c" "setup.c" "hotspot.c" "scrypt.c"
    INCLUDE_DIRS "."
    LDFRAGMENTS "linker.lf"
    PRIV_REQUIRES nvs_flash esp_netif esp_wifi esp_eth esp_event esp_timer esp_psram console fatfs sdmmc esp_driver_sdmmc
                  app_update esp_app_format sqlite3 mbedtls esp_http_server esp_http_client esp-tls lwip bt espressif__esp_hosted espressif__mdns spi_flash esp_lcd esp_driver_i2c esp_driver_ledc esp_driver_gpio esp_mm json mqtt esp_https_ota usb fatfs espressif__usb_host_msc espressif__usb_host_cdc_acm espressif__usb_host_ch34x_vcp espressif__usb_host_cp210x_vcp espressif__esp-serial-flasher espressif__thorvg esp_driver_jpeg esp_driver_ppa esp_rom pthread espcoredump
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
    target_add_binary_data(${COMPONENT_LIB} "${APP_JS}" TEXT)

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

    # The page a phone gets on the hub's own hotspot (hotspot.c).
    target_add_binary_data(${COMPONENT_LIB} "${COMPONENT_DIR}/hotspot.html" TEXT)

    # The co-processor's firmware (c6/build.py), put on it when it runs an older one (c6.c): the ESP32-C6's, and on the
    # ESP32-P4-NANO, which may have an ESP32-C5 instead, the C5's too.
    target_add_binary_data(${COMPONENT_LIB} "${COMPONENT_DIR}/../c6/network_adapter.rhc6" BINARY)
    if(CONFIG_RH_BOARD_ESP32_P4_NANO)
        target_add_binary_data(${COMPONENT_LIB} "${COMPONENT_DIR}/../c6/network_adapter_c5.rhc6" BINARY)
    endif()

    # The web app's icons and logo, for the board's own screen (ui_theme.c draws them when it starts).
    set(UI_ASSETS "${CMAKE_CURRENT_BINARY_DIR}/ui_assets.c")
    add_custom_command(
        OUTPUT ${UI_ASSETS}
        COMMAND ${NODE} "${COMPONENT_DIR}/../js/ui-assets.mjs" "${UI_ASSETS}"
        DEPENDS "${COMPONENT_DIR}/../js/ui-assets.mjs" "${REPO}/src/web/app/components/Icon.tsx" "${REPO}/src/web/public/icons/icon.svg"
        COMMENT "Taking the web app's icons for the screen"
        VERBATIM)
    target_sources(${COMPONENT_LIB} PRIVATE ${UI_ASSETS})

    # The web app's palettes, for the board's own screen (ui_theme.c).
    set(UI_PALETTES "${CMAKE_CURRENT_BINARY_DIR}/ui_palettes.c")
    add_custom_command(
        OUTPUT ${UI_PALETTES}
        COMMAND ${NODE} "${COMPONENT_DIR}/../js/ui-palettes.mjs" "${UI_PALETTES}"
        DEPENDS "${COMPONENT_DIR}/../js/ui-palettes.mjs" "${REPO}/src/web/app/styles.css" "${REPO}/src/web/app/palettes.css" "${REPO}/src/web/app/theme.ts"
        COMMENT "Taking the web app's colours for the screen"
        VERBATIM)
    target_sources(${COMPONENT_LIB} PRIVATE ${UI_PALETTES})

    # Every time zone, for setting the hub up on its screen or from a phone (setup.c).
    set(SETUP_ZONES "${CMAKE_CURRENT_BINARY_DIR}/setup_zones.c")
    add_custom_command(
        OUTPUT ${SETUP_ZONES}
        COMMAND ${NODE} "${COMPONENT_DIR}/../js/tz-c.mjs" "${SETUP_ZONES}"
        DEPENDS "${COMPONENT_DIR}/../js/tz-c.mjs" "${COMPONENT_DIR}/../js/tz.mjs"
        COMMENT "Listing the time zones"
        VERBATIM)
    target_sources(${COMPONENT_LIB} PRIVATE ${SETUP_ZONES})

    # LVGL's memory (lv_mem_psram.c): only LVGL, linked after this, calls it.
    target_link_libraries(${COMPONENT_LIB} INTERFACE "-u lv_malloc_core")

    # The fonts screen pictures are drawn with (pictures.c), as on a Pi.
    foreach(font Inter-Regular Inter-SemiBold Inter-Bold Inter-ExtraBold)
        target_add_binary_data(${COMPONENT_LIB} "${REPO}/src/server/screen/fonts/${font}.ttf" BINARY)
    endforeach()
endif()
