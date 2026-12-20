#pragma once

#include <stdint.h>
#include "sqlite3.h"

/**
 * Sets SQLite up for the hub: its memory in PSRAM, temporary files in `temp_dir` (on the microSD card: big sorts and
 * VACUUM can need far more than memory), and the "esp" VFS. Call once, before SQLite is used.
 */
int sqlite_esp_init(const char *temp_dir);

/** Bytes SQLite holds now (most of it the databases' page caches, up to their size as pages are read). */
int64_t sqlite_esp_memory(void);
