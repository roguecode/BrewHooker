/*
 * SQLite on the ESP32: the "esp" VFS, for files on the microSD card (FAT, through ESP-IDF's POSIX file API).
 *
 * Only the hub opens its database files, and only from this one process, so the locks between connections and the
 * WAL index (the "shared memory" of WAL mode) live in this process's memory rather than in the file system. That lets
 * the database use WAL mode as on a Pi, with more than one connection (a check on another task while the hub records).
 */
#include <errno.h>
#include <fcntl.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <unistd.h>
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_random.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "sqlite_esp.h"

static const char *TAG = "sqlite";

#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
#define MAX_PATH 512

// ---------------------------------------------------------------- memory: SQLite's in PSRAM

// What SQLite holds, for the console's `info` (its own count is off: SQLITE_DEFAULT_MEMSTATUS).
static int64_t s_used;

static int mem_size(void *p) { return p ? (int)heap_caps_get_allocated_size(p) : 0; }

static void *mem_malloc(int n)
{
    void *p = heap_caps_malloc(n, PSRAM);
    if (p) __atomic_add_fetch(&s_used, mem_size(p), __ATOMIC_RELAXED);
    return p;
}

static void mem_free(void *p)
{
    if (p) __atomic_sub_fetch(&s_used, mem_size(p), __ATOMIC_RELAXED);
    heap_caps_free(p);
}

static void *mem_realloc(void *p, int n)
{
    int was = mem_size(p);
    void *q = heap_caps_realloc(p, n, PSRAM);
    if (q) __atomic_add_fetch(&s_used, mem_size(q) - was, __ATOMIC_RELAXED);
    return q;
}

int64_t sqlite_esp_memory(void) { return __atomic_load_n(&s_used, __ATOMIC_RELAXED); }
static int mem_roundup(int n) { return (n + 7) & ~7; }
static int mem_init(void *x) { return SQLITE_OK; }
static void mem_shutdown(void *x) {}

static const sqlite3_mem_methods MEM = {
    .xMalloc = mem_malloc,
    .xFree = mem_free,
    .xRealloc = mem_realloc,
    .xSize = mem_size,
    .xRoundup = mem_roundup,
    .xInit = mem_init,
    .xShutdown = mem_shutdown,
};

// ---------------------------------------------------------------- mutexes: FreeRTOS's, for every kind SQLite asks for

struct sqlite3_mutex {
    SemaphoreHandle_t h;
    bool is_static;
};

// SQLITE_MUTEX_STATIC_MAIN (2) to SQLITE_MUTEX_STATIC_VFS3 (13).
#define STATIC_FIRST SQLITE_MUTEX_STATIC_MAIN
#define STATIC_LAST SQLITE_MUTEX_STATIC_VFS3
static sqlite3_mutex s_static_mutex[STATIC_LAST - STATIC_FIRST + 1];

static int mx_init(void)
{
    for (int i = 0; i <= STATIC_LAST - STATIC_FIRST; i++) {
        if (s_static_mutex[i].h) continue;
        s_static_mutex[i].h = xSemaphoreCreateRecursiveMutex();
        s_static_mutex[i].is_static = true;
        if (!s_static_mutex[i].h) return SQLITE_NOMEM;
    }
    return SQLITE_OK;
}

static int mx_end(void) { return SQLITE_OK; }

static sqlite3_mutex *mx_alloc(int id)
{
    if (id >= STATIC_FIRST && id <= STATIC_LAST) return &s_static_mutex[id - STATIC_FIRST];
    sqlite3_mutex *m = heap_caps_calloc(1, sizeof(*m), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!m) return NULL;
    // Recursive for SQLITE_MUTEX_FAST too: it's allowed, and simpler.
    m->h = xSemaphoreCreateRecursiveMutex();
    if (!m->h) {
        heap_caps_free(m);
        return NULL;
    }
    return m;
}

static void mx_free(sqlite3_mutex *m)
{
    if (!m || m->is_static) return;
    vSemaphoreDelete(m->h);
    heap_caps_free(m);
}

static void mx_enter(sqlite3_mutex *m) { xSemaphoreTakeRecursive(m->h, portMAX_DELAY); }
static int mx_try(sqlite3_mutex *m) { return xSemaphoreTakeRecursive(m->h, 0) == pdTRUE ? SQLITE_OK : SQLITE_BUSY; }
static void mx_leave(sqlite3_mutex *m) { xSemaphoreGiveRecursive(m->h); }

static const sqlite3_mutex_methods MUTEX = {
    .xMutexInit = mx_init,
    .xMutexEnd = mx_end,
    .xMutexAlloc = mx_alloc,
    .xMutexFree = mx_free,
    .xMutexEnter = mx_enter,
    .xMutexTry = mx_try,
    .xMutexLeave = mx_leave,
};

// ---------------------------------------------------------------- one file, however many connections have it open

typedef struct inode {
    struct inode *next;
    char path[MAX_PATH];
    int refs;
    // One file handle for every connection: FatFs doesn't keep two handles on the same file in step (each has its
    // own idea of the size and clusters), and pread/pwrite don't depend on a shared position. Opened again when FatFs
    // fails it (failed()).
    int fd;
    // Handles FatFs failed (failed()), kept open until the last connection lets go: a call that read n->fd just before
    // can still be using one, and a closed one's number would go to the next file opened anywhere.
    int stale[4];
    int n_stale;
    bool readonly;
    // Database locks (SQLite's SHARED, RESERVED, PENDING and EXCLUSIVE). Only one handle can hold RESERVED or more.
    int shared;
    bool reserved;
    bool pending;
    bool exclusive;
    // The WAL index, and its locks: for each, how many hold it shared, or -1 when one holds it exclusively.
    int shm_refs;
    int region_size;
    int n_region;
    void **region;
    int shm_lock[SQLITE_SHM_NLOCK];
} inode_t;

typedef struct {
    sqlite3_file base;
    int fd;               // the inode's
    inode_t *inode;
    int lock;
    bool shm;
    uint16_t shm_shared;  // WAL-index locks this handle holds, by bit
    uint16_t shm_excl;
    char *delete_path;    // deleted when closed (temporary files)
} esp_file_t;

static SemaphoreHandle_t s_mx;
static inode_t *s_inodes;

#define LOCK() xSemaphoreTake(s_mx, portMAX_DELAY)
#define UNLOCK() xSemaphoreGive(s_mx)

static inode_t *inode_find(const char *path)
{
    for (inode_t *n = s_inodes; n; n = n->next) {
        if (!strcmp(n->path, path)) return n;
    }
    return NULL;
}

/** A new inode for a file just opened as `fd`. */
static inode_t *inode_new(const char *path, int fd)
{
    inode_t *n = heap_caps_calloc(1, sizeof(*n), PSRAM);
    if (!n) return NULL;
    snprintf(n->path, sizeof(n->path), "%s", path);
    n->refs = 1;
    n->fd = fd;
    n->next = s_inodes;
    s_inodes = n;
    return n;
}

static void shm_free(inode_t *n)
{
    for (int i = 0; i < n->n_region; i++) heap_caps_free(n->region[i]);
    heap_caps_free(n->region);
    n->region = NULL;
    n->n_region = 0;
    n->region_size = 0;
}

/** Lets go of an inode; the last one out closes the file. True if it was the last. */
static bool inode_put(inode_t *n)
{
    if (--n->refs > 0) return false;
    for (inode_t **at = &s_inodes; *at; at = &(*at)->next) {
        if (*at == n) {
            *at = n->next;
            break;
        }
    }
    if (n->fd >= 0) close(n->fd);
    for (int i = 0; i < n->n_stale; i++) close(n->stale[i]);
    shm_free(n);
    heap_caps_free(n);
    return true;
}

// ---------------------------------------------------------------- reading and writing

/**
 * A call on `fd` failed: the card driver couldn't do a read or write, say. FatFs then fails every call on that handle
 * until it's closed, so the file is opened again for the calls after this one. This one still fails, so SQLite
 * abandons its transaction: whatever the old handle hadn't written out yet was that transaction's (a commit syncs).
 */
static void failed(inode_t *n, int fd, int err)
{
    LOCK();
    // Another connection got there first.
    if (n->fd == fd) {
        int again = open(n->path, n->readonly ? O_RDONLY : O_RDWR);
        if (again >= 0) {
            n->fd = again;
            // Kept (n->stale); only a card failing over and over runs out of room for them.
            if (n->n_stale == (int)(sizeof(n->stale) / sizeof(n->stale[0]))) {
                close(n->stale[0]);
                memmove(n->stale, n->stale + 1, sizeof(n->stale) - sizeof(n->stale[0]));
                n->n_stale--;
            }
            n->stale[n->n_stale++] = fd;
            ESP_LOGW(TAG, "%s failed (%s): opened it again", n->path, strerror(err));
        } else {
            ESP_LOGE(TAG, "%s failed (%s) and couldn't be opened again (%s)", n->path, strerror(err), strerror(errno));
        }
    }
    UNLOCK();
}

static int x_read(sqlite3_file *f, void *buf, int amt, sqlite3_int64 ofst)
{
    esp_file_t *p = (esp_file_t *)f;
    int fd = p->inode->fd;
    // Never past the end: FatFs grows a file opened for writing when a read seeks beyond it (pread is a seek and
    // a read), which would turn a new, empty database into one SQLite takes for damaged.
    struct stat st;
    if (fstat(fd, &st) != 0) {
        failed(p->inode, fd, errno);
        return SQLITE_IOERR_READ;
    }
    sqlite3_int64 left = st.st_size - ofst;
    int want = left <= 0 ? 0 : left < amt ? (int)left : amt;
    int got = 0;
    while (got < want) {
        ssize_t r = pread(fd, (char *)buf + got, want - got, ofst + got);
        if (r < 0) {
            if (errno == EINTR) continue;
            failed(p->inode, fd, errno);
            return SQLITE_IOERR_READ;
        }
        if (r == 0) break;
        got += r;
    }
    if (got < amt) {
        memset((char *)buf + got, 0, amt - got);
        return SQLITE_IOERR_SHORT_READ;
    }
    return SQLITE_OK;
}

static int x_write(sqlite3_file *f, const void *buf, int amt, sqlite3_int64 ofst)
{
    esp_file_t *p = (esp_file_t *)f;
    int fd = p->inode->fd;
    int done = 0;
    while (done < amt) {
        ssize_t w = pwrite(fd, (const char *)buf + done, amt - done, ofst + done);
        if (w < 0) {
            if (errno == EINTR) continue;
            if (errno == ENOSPC) return SQLITE_FULL;
            failed(p->inode, fd, errno);
            return SQLITE_IOERR_WRITE;
        }
        if (w == 0) return SQLITE_FULL;
        done += w;
    }
    return SQLITE_OK;
}

static int x_truncate(sqlite3_file *f, sqlite3_int64 size)
{
    esp_file_t *p = (esp_file_t *)f;
    int fd = p->inode->fd;
    // Synced at once: FatFs frees the clusters in its table straight away, but the file's entry keeps pointing at them
    // until it's synced, so a cut before that (the WAL emptied, and no commit yet) leaves a file in clusters that are
    // free, or another file's.
    if (ftruncate(fd, (off_t)size) == 0 && fsync(fd) == 0) return SQLITE_OK;
    failed(p->inode, fd, errno);
    return SQLITE_IOERR_TRUNCATE;
}

static int x_sync(sqlite3_file *f, int flags)
{
    esp_file_t *p = (esp_file_t *)f;
    int fd = p->inode->fd;
    if (fsync(fd) == 0) return SQLITE_OK;
    failed(p->inode, fd, errno);
    return SQLITE_IOERR_FSYNC;
}

static int x_file_size(sqlite3_file *f, sqlite3_int64 *size)
{
    esp_file_t *p = (esp_file_t *)f;
    struct stat st;
    if (fstat(p->inode->fd, &st) != 0) return SQLITE_IOERR_FSTAT;
    *size = st.st_size;
    return SQLITE_OK;
}

// ---------------------------------------------------------------- database locks

static int x_lock(sqlite3_file *f, int level)
{
    esp_file_t *p = (esp_file_t *)f;
    if (p->lock >= level) return SQLITE_OK;
    inode_t *n = p->inode;
    int rc = SQLITE_OK;
    LOCK();
    if (level == SQLITE_LOCK_SHARED) {
        if (n->pending || n->exclusive) {
            rc = SQLITE_BUSY;
        } else {
            n->shared++;
            p->lock = SQLITE_LOCK_SHARED;
        }
    } else if (level == SQLITE_LOCK_RESERVED) {
        if (n->reserved) {
            rc = SQLITE_BUSY;
        } else {
            n->reserved = true;
            p->lock = SQLITE_LOCK_RESERVED;
        }
    } else if (level == SQLITE_LOCK_EXCLUSIVE) {
        // Through PENDING: no new readers from here on, and EXCLUSIVE once the readers there are have gone.
        if (p->lock < SQLITE_LOCK_RESERVED) {
            if (n->reserved) {
                rc = SQLITE_BUSY;
                goto out;
            }
            n->reserved = true;
        }
        n->pending = true;
        p->lock = SQLITE_LOCK_PENDING;
        if (n->shared > 1) {
            rc = SQLITE_BUSY;
        } else {
            n->exclusive = true;
            p->lock = SQLITE_LOCK_EXCLUSIVE;
        }
    }
out:
    UNLOCK();
    return rc;
}

static int x_unlock(sqlite3_file *f, int level)
{
    esp_file_t *p = (esp_file_t *)f;
    if (p->lock <= level) return SQLITE_OK;
    inode_t *n = p->inode;
    LOCK();
    if (p->lock >= SQLITE_LOCK_RESERVED) {
        n->reserved = false;
        n->pending = false;
        n->exclusive = false;
    }
    if (level == SQLITE_LOCK_NONE && p->lock >= SQLITE_LOCK_SHARED) n->shared--;
    p->lock = level;
    UNLOCK();
    return SQLITE_OK;
}

static int x_check_reserved(sqlite3_file *f, int *out)
{
    esp_file_t *p = (esp_file_t *)f;
    LOCK();
    *out = p->inode->reserved || p->inode->pending || p->inode->exclusive;
    UNLOCK();
    return SQLITE_OK;
}

static int x_file_control(sqlite3_file *f, int op, void *arg)
{
    if (op == SQLITE_FCNTL_VFSNAME) {
        *(char **)arg = sqlite3_mprintf("esp");
        return SQLITE_OK;
    }
    return SQLITE_NOTFOUND;
}

static int x_sector_size(sqlite3_file *f) { return 4096; }

// A microSD card makes no promises about what a power cut does to the sectors around one being written.
static int x_device_characteristics(sqlite3_file *f) { return 0; }

// ---------------------------------------------------------------- the WAL index

static int x_shm_map(sqlite3_file *f, int i, int size, int extend, void volatile **pp)
{
    esp_file_t *p = (esp_file_t *)f;
    inode_t *n = p->inode;
    int rc = SQLITE_OK;
    *pp = NULL;
    LOCK();
    if (!p->shm) {
        p->shm = true;
        n->shm_refs++;
    }
    if (n->region_size && n->region_size != size) {
        rc = SQLITE_IOERR_SHMSIZE;
        goto out;
    }
    if (i >= n->n_region) {
        if (!extend) goto out;
        void **r = heap_caps_realloc(n->region, (i + 1) * sizeof(void *), PSRAM);
        if (!r) {
            rc = SQLITE_NOMEM;
            goto out;
        }
        memset(r + n->n_region, 0, (i + 1 - n->n_region) * sizeof(void *));
        n->region = r;
        n->n_region = i + 1;
    }
    if (!n->region[i]) {
        if (!extend) goto out;
        n->region[i] = heap_caps_calloc(1, size, PSRAM);
        if (!n->region[i]) {
            rc = SQLITE_NOMEM;
            goto out;
        }
    }
    n->region_size = size;
    *pp = n->region[i];
out:
    UNLOCK();
    return rc;
}

static void shm_release(esp_file_t *p, uint16_t mask)
{
    inode_t *n = p->inode;
    for (int k = 0; k < SQLITE_SHM_NLOCK; k++) {
        uint16_t b = 1u << k;
        if (!(mask & b)) continue;
        if (p->shm_excl & b) {
            n->shm_lock[k] = 0;
            p->shm_excl &= ~b;
        } else if (p->shm_shared & b) {
            n->shm_lock[k]--;
            p->shm_shared &= ~b;
        }
    }
}

static int x_shm_lock(sqlite3_file *f, int ofst, int count, int flags)
{
    esp_file_t *p = (esp_file_t *)f;
    inode_t *n = p->inode;
    uint16_t mask = (uint16_t)(((1u << count) - 1) << ofst);
    int rc = SQLITE_OK;
    LOCK();
    if (flags & SQLITE_SHM_UNLOCK) {
        shm_release(p, mask);
    } else if (flags & SQLITE_SHM_SHARED) {
        for (int k = ofst; k < ofst + count && rc == SQLITE_OK; k++) {
            uint16_t b = 1u << k;
            if ((p->shm_shared | p->shm_excl) & b) continue;
            if (n->shm_lock[k] < 0) rc = SQLITE_BUSY;
        }
        for (int k = ofst; k < ofst + count && rc == SQLITE_OK; k++) {
            uint16_t b = 1u << k;
            if ((p->shm_shared | p->shm_excl) & b) continue;
            n->shm_lock[k]++;
            p->shm_shared |= b;
        }
    } else {
        for (int k = ofst; k < ofst + count && rc == SQLITE_OK; k++) {
            uint16_t b = 1u << k;
            if (p->shm_excl & b) continue;
            int others = n->shm_lock[k] < 0 ? 1 : n->shm_lock[k] - ((p->shm_shared & b) ? 1 : 0);
            if (others) rc = SQLITE_BUSY;
        }
        for (int k = ofst; k < ofst + count && rc == SQLITE_OK; k++) {
            uint16_t b = 1u << k;
            if (p->shm_excl & b) continue;
            p->shm_shared &= ~b;
            n->shm_lock[k] = -1;
            p->shm_excl |= b;
        }
    }
    UNLOCK();
    return rc;
}

static void x_shm_barrier(sqlite3_file *f)
{
    __sync_synchronize();
    LOCK();
    UNLOCK();
}

static int x_shm_unmap(sqlite3_file *f, int delete_flag)
{
    esp_file_t *p = (esp_file_t *)f;
    inode_t *n = p->inode;
    LOCK();
    if (p->shm) {
        shm_release(p, 0xffff);
        p->shm = false;
        // The last connection gone: the next one rebuilds the index from the WAL file.
        if (--n->shm_refs == 0) shm_free(n);
    }
    UNLOCK();
    return SQLITE_OK;
}

// ---------------------------------------------------------------- opening and closing

static int x_close(sqlite3_file *f)
{
    esp_file_t *p = (esp_file_t *)f;
    if (p->shm) x_shm_unmap(f, 0);
    if (p->lock != SQLITE_LOCK_NONE) x_unlock(f, SQLITE_LOCK_NONE);
    bool last = false;
    if (p->inode) {
        LOCK();
        last = inode_put(p->inode);
        UNLOCK();
        p->inode = NULL;
    }
    p->fd = -1;
    if (p->delete_path) {
        // Only once the file is closed: FatFs mustn't remove a file that's open.
        if (last) unlink(p->delete_path);
        heap_caps_free(p->delete_path);
        p->delete_path = NULL;
    }
    return SQLITE_OK;
}

static const sqlite3_io_methods IO = {
    .iVersion = 2,
    .xClose = x_close,
    .xRead = x_read,
    .xWrite = x_write,
    .xTruncate = x_truncate,
    .xSync = x_sync,
    .xFileSize = x_file_size,
    .xLock = x_lock,
    .xUnlock = x_unlock,
    .xCheckReservedLock = x_check_reserved,
    .xFileControl = x_file_control,
    .xSectorSize = x_sector_size,
    .xDeviceCharacteristics = x_device_characteristics,
    .xShmMap = x_shm_map,
    .xShmLock = x_shm_lock,
    .xShmBarrier = x_shm_barrier,
    .xShmUnmap = x_shm_unmap,
};

static char *dup_psram(const char *s)
{
    size_t n = strlen(s) + 1;
    char *d = heap_caps_malloc(n, PSRAM);
    if (d) memcpy(d, s, n);
    return d;
}

static int x_open(sqlite3_vfs *vfs, sqlite3_filename name, sqlite3_file *f, int flags, int *out_flags)
{
    esp_file_t *p = (esp_file_t *)f;
    memset(p, 0, sizeof(*p));
    p->fd = -1;
    char tmp[MAX_PATH];
    const char *path = name;
    if (!path) {
        // A temporary file (a big sort, VACUUM): in the temporary folder, gone when closed.
        snprintf(tmp, sizeof(tmp), "%s/sqlite-%08lx%08lx.tmp", sqlite3_temp_directory ? sqlite3_temp_directory : "/sd",
                 (unsigned long)esp_random(), (unsigned long)esp_random());
        path = tmp;
        flags |= SQLITE_OPEN_CREATE | SQLITE_OPEN_EXCLUSIVE | SQLITE_OPEN_DELETEONCLOSE;
    }
    if (flags & SQLITE_OPEN_DELETEONCLOSE) {
        p->delete_path = dup_psram(path);
        if (!p->delete_path) return SQLITE_NOMEM;
    }
    int rc = SQLITE_OK;
    LOCK();
    inode_t *n = inode_find(path);
    if (n) {
        // Already open on another connection: share its handle.
        if (flags & SQLITE_OPEN_EXCLUSIVE) rc = SQLITE_CANTOPEN;
        else n->refs++;
    } else {
        // Read and write whenever the file allows it, even for a read-only connection (SQLite keeps that one from
        // writing), so a connection that writes later can share the handle.
        int oflags = O_RDWR;
        if (flags & SQLITE_OPEN_CREATE) oflags |= O_CREAT;
        if (flags & SQLITE_OPEN_EXCLUSIVE) oflags |= O_EXCL;
        int fd = open(path, oflags, 0644);
        bool readonly = false;
        if (fd < 0 && errno != ENOENT && errno != EEXIST) {
            fd = open(path, O_RDONLY);
            readonly = fd >= 0;
            if (fd >= 0) flags = (flags & ~(SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE)) | SQLITE_OPEN_READONLY;
        }
        if (fd < 0) {
            rc = SQLITE_CANTOPEN;
        } else {
            n = inode_new(path, fd);
            if (!n) {
                close(fd);
                rc = SQLITE_NOMEM;
            } else {
                n->readonly = readonly;
            }
        }
    }
    UNLOCK();
    if (rc != SQLITE_OK) {
        heap_caps_free(p->delete_path);
        p->delete_path = NULL;
        return rc;
    }
    p->inode = n;
    p->fd = n->fd;
    p->base.pMethods = &IO;
    if (out_flags) *out_flags = flags;
    return SQLITE_OK;
}

static int x_delete(sqlite3_vfs *vfs, const char *name, int sync_dir)
{
    // FatFs mustn't remove a file that's open (SQLite closes journals and logs before deleting them).
    LOCK();
    bool open = inode_find(name) != NULL;
    UNLOCK();
    if (open) return SQLITE_IOERR_DELETE;
    if (unlink(name) == 0) return SQLITE_OK;
    return errno == ENOENT ? SQLITE_IOERR_DELETE_NOENT : SQLITE_IOERR_DELETE;
}

static int x_access(sqlite3_vfs *vfs, const char *name, int flags, int *out)
{
    struct stat st;
    int r = stat(name, &st);
    // An empty file counts as missing (as in SQLite's unix VFS): a journal left empty is no journal.
    if (flags == SQLITE_ACCESS_EXISTS) *out = r == 0 && (!S_ISREG(st.st_mode) || st.st_size > 0);
    else *out = r == 0;
    return SQLITE_OK;
}

static int x_full_pathname(sqlite3_vfs *vfs, const char *name, int n, char *out)
{
    int len = name[0] == '/' ? snprintf(out, n, "%s", name) : snprintf(out, n, "/sd/%s", name);
    return len < n ? SQLITE_OK : SQLITE_CANTOPEN;
}

static int x_randomness(sqlite3_vfs *vfs, int n, char *out)
{
    esp_fill_random(out, n);
    return n;
}

static int x_sleep(sqlite3_vfs *vfs, int us)
{
    TickType_t t = pdMS_TO_TICKS((us + 999) / 1000);
    vTaskDelay(t ? t : 1);
    return us;
}

static int x_current_time_int64(sqlite3_vfs *vfs, sqlite3_int64 *out)
{
    struct timeval tv;
    gettimeofday(&tv, NULL);
    // Julian day number in milliseconds.
    *out = (sqlite3_int64)tv.tv_sec * 1000 + tv.tv_usec / 1000 + 210866760000000LL;
    return SQLITE_OK;
}

static int x_current_time(sqlite3_vfs *vfs, double *out)
{
    sqlite3_int64 ms;
    x_current_time_int64(vfs, &ms);
    *out = ms / 86400000.0;
    return SQLITE_OK;
}

static int x_last_error(sqlite3_vfs *vfs, int n, char *out)
{
    int e = errno;
    if (n > 0) snprintf(out, n, "%s", strerror(e));
    return e;
}

static sqlite3_vfs VFS = {
    .iVersion = 2,
    .szOsFile = sizeof(esp_file_t),
    .mxPathname = MAX_PATH,
    .zName = "esp",
    .xOpen = x_open,
    .xDelete = x_delete,
    .xAccess = x_access,
    .xFullPathname = x_full_pathname,
    .xRandomness = x_randomness,
    .xSleep = x_sleep,
    .xCurrentTime = x_current_time,
    .xGetLastError = x_last_error,
    .xCurrentTimeInt64 = x_current_time_int64,
};

// ---------------------------------------------------------------- set-up

int sqlite3_os_init(void)
{
    if (!s_mx) s_mx = xSemaphoreCreateMutex();
    if (!s_mx) return SQLITE_NOMEM;
    return sqlite3_vfs_register(&VFS, 1);
}

int sqlite3_os_end(void) { return SQLITE_OK; }

int sqlite_esp_init(const char *temp_dir)
{
    int rc = sqlite3_config(SQLITE_CONFIG_MALLOC, &MEM);
    if (rc == SQLITE_OK) rc = sqlite3_config(SQLITE_CONFIG_MUTEX, &MUTEX);
    if (rc == SQLITE_OK) rc = sqlite3_initialize();
    if (rc != SQLITE_OK) {
        ESP_LOGE(TAG, "SQLite didn't start (%d)", rc);
        return rc;
    }
    mkdir(temp_dir, 0755);
    sqlite3_temp_directory = sqlite3_mprintf("%s", temp_dir);
    ESP_LOGI(TAG, "SQLite %s, temporary files in %s", sqlite3_libversion(), temp_dir);
    return SQLITE_OK;
}
