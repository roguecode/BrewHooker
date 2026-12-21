// Flash work from a task with its stack in PSRAM (the JavaScript engine's): see flash_job.c.
#pragma once

#include "esp_err.h"

typedef esp_err_t (*flash_job_fn)(void *arg);

/** fn(arg) on a task with its stack in internal RAM (or right here, when this one's is). Waits for it. */
esp_err_t flash_job(flash_job_fn fn, void *arg);
