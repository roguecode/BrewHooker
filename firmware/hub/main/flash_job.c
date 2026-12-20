/*
 * Work that writes or reads the flash (NVS, the OTA data) from a task whose stack is in PSRAM, like the JavaScript
 * engine's: while the flash is busy the caches are off, so the stack must be in internal RAM. flash_job runs such work
 * on a short-lived task that has one, and waits for it.
 */
#include "flash_job.h"
#include "esp_memory_utils.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

typedef struct {
    flash_job_fn fn;
    void *arg;
    esp_err_t result;
    SemaphoreHandle_t done;
} job_t;

static void run(void *p)
{
    job_t *j = p;
    j->result = j->fn(j->arg);
    xSemaphoreGive(j->done);
    vTaskDelete(NULL);
}

esp_err_t flash_job(flash_job_fn fn, void *arg)
{
    int here;
    if (esp_ptr_internal(&here)) return fn(arg);
    job_t j = {.fn = fn, .arg = arg, .result = ESP_FAIL, .done = xSemaphoreCreateBinary()};
    if (!j.done) return ESP_ERR_NO_MEM;
    if (xTaskCreate(run, "flash-job", 4096, &j, 5, NULL) != pdPASS) {
        vSemaphoreDelete(j.done);
        return ESP_ERR_NO_MEM;
    }
    xSemaphoreTake(j.done, portMAX_DELAY);
    vSemaphoreDelete(j.done);
    return j.result;
}
