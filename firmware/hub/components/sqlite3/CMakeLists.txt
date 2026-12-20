# SQLite: the same engine and file format as the hub on a Pi, so a database moves between them unchanged. Its source
# (the amalgamation, public domain) is downloaded from sqlite.org when the firmware is first built, checked against the
# SHA3-256 sqlite.org publishes for it.
set(SQLITE_VERSION 3550000)
set(SQLITE_YEAR 2026)
set(SQLITE_SHA3_256 d1ae05ff834bde94ce8d795034d3727ea12fae09711b96703539ba580b824214)
set(SQLITE_DIR "${CMAKE_BINARY_DIR}/sqlite-amalgamation-${SQLITE_VERSION}")

if(NOT CMAKE_BUILD_EARLY_EXPANSION AND NOT EXISTS "${SQLITE_DIR}/sqlite3.c")
    set(zip "${CMAKE_BINARY_DIR}/sqlite-amalgamation-${SQLITE_VERSION}.zip")
    file(DOWNLOAD "https://sqlite.org/${SQLITE_YEAR}/sqlite-amalgamation-${SQLITE_VERSION}.zip" "${zip}"
        EXPECTED_HASH SHA3_256=${SQLITE_SHA3_256} STATUS status)
    list(GET status 0 code)
    if(NOT code EQUAL 0)
        message(FATAL_ERROR "Couldn't download SQLite: ${status}")
    endif()
    file(ARCHIVE_EXTRACT INPUT "${zip}" DESTINATION "${CMAKE_BINARY_DIR}")
endif()

idf_component_register(
    SRCS "${SQLITE_DIR}/sqlite3.c" "sqlite_esp.c"
    INCLUDE_DIRS "include" "${SQLITE_DIR}"
    PRIV_REQUIRES esp_hw_support heap vfs
)

# The same features the Pi's SQLite (Node's) has that the hub could use, built for one process with no shared
# memory between processes: the files are only ever opened by the hub (sqlite_esp.c). The mutexes are FreeRTOS's,
# given to SQLite when it starts (SQLITE_MUTEX_NOOP only stands for "not built in").
target_compile_definitions(${COMPONENT_LIB} PRIVATE
    SQLITE_OS_OTHER=1
    SQLITE_THREADSAFE=1
    SQLITE_MUTEX_NOOP=1
    SQLITE_DEFAULT_MEMSTATUS=0
    SQLITE_ENABLE_MATH_FUNCTIONS=1
    SQLITE_ENABLE_DBSTAT_VTAB=1
    SQLITE_OMIT_LOAD_EXTENSION=1
    SQLITE_MAX_MMAP_SIZE=0
    SQLITE_MAX_WORKER_THREADS=0
    SQLITE_TEMP_STORE=1
    SQLITE_DEFAULT_SECTOR_SIZE=4096
)
set_source_files_properties("${SQLITE_DIR}/sqlite3.c" PROPERTIES COMPILE_OPTIONS
    "-Wno-unused-function;-Wno-unused-variable;-Wno-unused-but-set-variable;-Wno-implicit-fallthrough;-Wno-misleading-indentation;-Wno-cast-function-type;-Wno-format")
