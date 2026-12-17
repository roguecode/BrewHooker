// The hub's log on the microSD card (/sd/logs), so someone can send it in when the hub won't join their network or
// something goes wrong. See log_file.c.
#pragma once

#include <stdbool.h>
#include <stddef.h>

#define LOG_DIR "/sd/logs"

/** Copies everything logged from now on (info and up) into memory, and onto the card once it's mounted. Call first. */
void log_file_start(void);
/** Logs why the board started (and a crash summary after a crash). Once the clock and the card are up, if they are. */
void log_file_started(void);
/** Writes what's waiting to the card now (waits up to `ms` for it). */
void log_file_flush(int ms);
/** Closes the file and holds new lines in memory (before the card is formatted); log_file_resume opens it again. */
void log_file_pause(void);
void log_file_resume(void);
/** The newest lines still in memory (the last 64 KB), oldest first: for when there's no card. Returns the length. */
size_t log_file_recent(char *out, size_t len);
