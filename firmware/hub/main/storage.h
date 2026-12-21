#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"

/** Where the microSD card is mounted: the hub's data folder lives under it. */
#define STORAGE_ROOT "/sd"

/**
 * Mounts the microSD card. Never formats it: a card that won't mount is left as it is (it holds people's data),
 * and only `storage_format` (asked for by hand) formats one.
 */
esp_err_t storage_mount(void);
bool storage_mounted(void);
/** A card is in, but it has no FAT file system the hub can read (exFAT, say): formatting it would make it usable. */
bool storage_unformatted(void);
/** Free and total bytes on the card. */
esp_err_t storage_space(uint64_t *free_bytes, uint64_t *total_bytes);
/** The card's name and size for the log and diagnostics. */
void storage_describe(char *out, size_t len);
/** Formats the card (FAT32) and mounts it. Everything on it is lost. */
esp_err_t storage_format(void);
/**
 * rename(from, to) that replaces `to` as POSIX does, and keeps it whole through a power cut: FAT's rename won't
 * replace a file, so the old one is moved aside (`to` + STORAGE_ASIDE) first and removed after. Mounting finishes or
 * undoes one that was cut short, so `to` is always the old file or the new one. Returns 0, or -1 with errno set.
 */
int storage_replace(const char *from, const char *to);
#define STORAGE_ASIDE ".rh-old"
/**
 * unlink(path) and rmdir(path) that never free data another name still has: a power cut part way through a rename can
 * leave one file under two names (storage.c). Then only `path`'s name goes (a folder stays). Return 0, or -1 with
 * errno set.
 */
int storage_unlink(const char *path);
int storage_rmdir(const char *path);
/**
 * Before a file is written afresh (opened with "w" or O_TRUNC): removes it if it's there, with storage_unlink, so a
 * name that's a second one for another file's data only loses its name instead of that data being freed.
 */
void storage_clear(const char *path);
