#pragma once

#include "quickjs.h"

/** Adds `__sqlite` to the engine: SQLite for js/node/sqlite.ts, which gives the hub's code node:sqlite's API. */
void js_sqlite_install(JSContext *ctx);
