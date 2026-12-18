#pragma once

#include <stdbool.h>
#include <stddef.h>
#include "esp_err.h"
#include "quickjs.h"

/** Work for the engine's task: runs there, with the engine's context. */
typedef void (*js_host_fn)(JSContext *ctx, void *arg);

/**
 * Starts the JavaScript engine on a task of its own and runs `app` (the bundled hub, `len` bytes, followed by a
 * NUL) in it. Everything JavaScript happens on that task; other tasks hand it work with `js_host_post`.
 */
esp_err_t js_host_start(const char *app, size_t len);

/** Runs fn(ctx, arg) on the engine's task, after what's already waiting. False if too much is waiting already. */
bool js_host_post(js_host_fn fn, void *arg);

/** The engine's task is there to post to (js_host_start has run). */
bool js_host_started(void);

/** Room to post to it, with some to spare for what natives post back. */
bool js_host_has_room(void);

/** Evaluates `code` (malloc'd; the host frees it) on the engine's task and prints the result. */
bool js_host_eval_async(char *code);
