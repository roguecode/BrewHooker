/*
 * SQLite for the hub's JavaScript, behaving as Node's node:sqlite does (js/node/sqlite.ts builds its API on this), so
 * the same code stores the same values on an ESP32 as on a Pi: numbers are bound as REAL (integer columns store whole
 * ones as integers), bigints as INTEGER; booleans and undefined can't be bound; rows are objects without a prototype;
 * integers beyond 2^53 can't be read; errors carry code ERR_SQLITE_ERROR, errcode and errstr.
 */
#include <stdlib.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "js_host.h"
#include "js_sqlite.h"
#include "sqlite3.h"

static JSClassID s_db_class;
static JSClassID s_stmt_class;

#define MAX_SAFE_INTEGER 9007199254740991LL

typedef struct stmt stmt_t;

/** A connection, and the statements prepared on it (finalized when it's closed, as node:sqlite does). */
typedef struct {
    sqlite3 *db;
    int refs;  // its JavaScript object, and each statement object
    stmt_t *stmts;
} db_t;

struct stmt {
    sqlite3_stmt *st;
    db_t *owner;
    stmt_t *prev, *next;
};

static void db_release(JSRuntime *rt, db_t *d)
{
    if (--d->refs > 0) return;
    if (d->db) sqlite3_close_v2(d->db);
    js_free_rt(rt, d);
}

static void stmt_unlink(stmt_t *s)
{
    if (s->prev) s->prev->next = s->next;
    else if (s->owner) s->owner->stmts = s->next;
    if (s->next) s->next->prev = s->prev;
    s->prev = s->next = NULL;
}

/** Closes the connection: its statements are finalized first, so it really closes (and checkpoints its WAL). */
static void db_close(db_t *d)
{
    for (stmt_t *s = d->stmts; s; s = s->next) {
        if (s->st) sqlite3_finalize(s->st);
        s->st = NULL;
    }
    if (d->db) sqlite3_close_v2(d->db);
    d->db = NULL;
}

static void db_finalizer(JSRuntime *rt, JSValueConst v)
{
    db_t *d = JS_GetOpaque(v, s_db_class);
    if (!d) return;
    // Statements that are still around keep the connection (close_v2) until they're collected too.
    if (d->db) sqlite3_close_v2(d->db);
    d->db = NULL;
    db_release(rt, d);
}

static void stmt_finalizer(JSRuntime *rt, JSValueConst v)
{
    stmt_t *s = JS_GetOpaque(v, s_stmt_class);
    if (!s) return;
    if (s->st) sqlite3_finalize(s->st);
    s->st = NULL;
    if (s->owner) {
        stmt_unlink(s);
        db_release(rt, s->owner);
    }
    js_free_rt(rt, s);
}

static const JSClassDef DB_CLASS = {.class_name = "SQLiteDatabase", .finalizer = db_finalizer};
static const JSClassDef STMT_CLASS = {.class_name = "SQLiteStatement", .finalizer = stmt_finalizer};

// ---------------------------------------------------------------- errors, as node:sqlite's

static JSValue throw_code(JSContext *ctx, JSValue e, const char *code)
{
    JS_SetPropertyStr(ctx, e, "code", JS_NewString(ctx, code));
    return JS_Throw(ctx, e);
}

static JSValue throw_sqlite(JSContext *ctx, sqlite3 *db, int rc)
{
    int code = db ? sqlite3_extended_errcode(db) : rc;
    const char *msg = db ? sqlite3_errmsg(db) : sqlite3_errstr(rc);
    JSValue e = JS_NewError(ctx);
    JS_SetPropertyStr(ctx, e, "message", JS_NewString(ctx, msg));
    JS_SetPropertyStr(ctx, e, "errcode", JS_NewInt32(ctx, code));
    JS_SetPropertyStr(ctx, e, "errstr", JS_NewString(ctx, sqlite3_errstr(code)));
    return throw_code(ctx, e, "ERR_SQLITE_ERROR");
}

static JSValue throw_typed(JSContext *ctx, const char *code, const char *message)
{
    JSValue e = JS_NewError(ctx);
    JS_SetPropertyStr(ctx, e, "message", JS_NewString(ctx, message));
    return throw_code(ctx, e, code);
}

static sqlite3 *db_of(JSContext *ctx, JSValueConst v)
{
    db_t *d = JS_GetOpaque(v, s_db_class);
    if (!d || !d->db) {
        throw_typed(ctx, "ERR_INVALID_STATE", "database is not open");
        return NULL;
    }
    return d->db;
}

static sqlite3_stmt *stmt_of(JSContext *ctx, JSValueConst v)
{
    stmt_t *s = JS_GetOpaque(v, s_stmt_class);
    if (!s || !s->st) {
        throw_typed(ctx, "ERR_INVALID_STATE", "statement has been finalized");
        return NULL;
    }
    return s->st;
}

// ---------------------------------------------------------------- values

static int bind_value(JSContext *ctx, sqlite3_stmt *st, int i, JSValueConst v)
{
    int rc;
    if (JS_IsNull(v)) {
        rc = sqlite3_bind_null(st, i);
    } else if (JS_IsNumber(v)) {
        double d;
        if (JS_ToFloat64(ctx, &d, v)) return -1;
        rc = sqlite3_bind_double(st, i, d);
    } else if (JS_IsBigInt(v)) {
        int64_t x;
        if (JS_ToBigInt64(ctx, &x, v)) return -1;
        rc = sqlite3_bind_int64(st, i, x);
    } else if (JS_IsString(v)) {
        size_t len;
        const char *s = JS_ToCStringLen(ctx, &len, v);
        if (!s) return -1;
        rc = sqlite3_bind_text64(st, i, s, len, SQLITE_TRANSIENT, SQLITE_UTF8);
        JS_FreeCString(ctx, s);
    } else if (JS_GetTypedArrayType(v) >= 0 || JS_IsArrayBuffer(v)) {
        size_t offset = 0, len = 0, per = 1;
        uint8_t *data;
        if (JS_IsArrayBuffer(v)) {
            data = JS_GetArrayBuffer(ctx, &len, v);
        } else {
            JSValue buf = JS_GetTypedArrayBuffer(ctx, v, &offset, &len, &per);
            if (JS_IsException(buf)) return -1;
            size_t all;
            data = JS_GetArrayBuffer(ctx, &all, buf);
            JS_FreeValue(ctx, buf);
        }
        if (!data && len) return -1;
        rc = sqlite3_bind_blob64(st, i, data ? data + offset : (const void *)"", len, SQLITE_TRANSIENT);
    } else {
        char msg[80];
        snprintf(msg, sizeof(msg), "Provided value cannot be bound to SQLite parameter %d.", i);
        throw_typed(ctx, "ERR_INVALID_ARG_TYPE", msg);
        return -1;
    }
    if (rc != SQLITE_OK) {
        throw_sqlite(ctx, sqlite3_db_handle(st), rc);
        return -1;
    }
    return 0;
}

/** Binds `named` (an object, or undefined) and `anon` (an array) to the statement's parameters, as node:sqlite does. */
static int bind_all(JSContext *ctx, sqlite3_stmt *st, JSValueConst named, JSValueConst anon)
{
    sqlite3_reset(st);
    sqlite3_clear_bindings(st);
    int n = sqlite3_bind_parameter_count(st);
    int64_t anon_len = 0;
    if (JS_IsArray(anon) && JS_GetLength(ctx, anon, &anon_len)) return -1;
    int64_t next = 0;
    bool has_named = JS_IsObject(named);
    for (int i = 1; i <= n; i++) {
        const char *name = sqlite3_bind_parameter_name(st, i);
        JSValue v;
        if (name && name[0] != '?') {
            if (!has_named) continue;
            v = JS_GetPropertyStr(ctx, named, name + 1);
            if (JS_IsUndefined(v)) v = JS_GetPropertyStr(ctx, named, name);
            if (JS_IsException(v)) return -1;
            if (JS_IsUndefined(v)) continue;
        } else {
            if (next >= anon_len) continue;
            v = JS_GetPropertyInt64(ctx, anon, next++);
            if (JS_IsException(v)) return -1;
        }
        int r = bind_value(ctx, st, i, v);
        JS_FreeValue(ctx, v);
        if (r) return -1;
    }
    return 0;
}

static JSValue column_value(JSContext *ctx, sqlite3_stmt *st, int c)
{
    switch (sqlite3_column_type(st, c)) {
    case SQLITE_INTEGER: {
        int64_t x = sqlite3_column_int64(st, c);
        if (x > MAX_SAFE_INTEGER || x < -MAX_SAFE_INTEGER) {
            char msg[96];
            snprintf(msg, sizeof(msg), "Value is too large to be represented as a JavaScript number: %lld", (long long)x);
            return throw_typed(ctx, "ERR_OUT_OF_RANGE", msg);
        }
        return JS_NewInt64(ctx, x);
    }
    case SQLITE_FLOAT:
        return JS_NewFloat64(ctx, sqlite3_column_double(st, c));
    case SQLITE_TEXT:
        return JS_NewStringLen(ctx, (const char *)sqlite3_column_text(st, c), sqlite3_column_bytes(st, c));
    case SQLITE_BLOB: {
        const void *b = sqlite3_column_blob(st, c);
        return JS_NewUint8ArrayCopy(ctx, b ? b : (const void *)"", sqlite3_column_bytes(st, c));
    }
    default:
        return JS_NULL;
    }
}

typedef struct {
    int n;
    JSAtom *names;
} columns_t;

static int columns_get(JSContext *ctx, sqlite3_stmt *st, columns_t *cols)
{
    cols->n = sqlite3_column_count(st);
    cols->names = cols->n ? js_malloc(ctx, cols->n * sizeof(JSAtom)) : NULL;
    if (cols->n && !cols->names) return -1;
    for (int c = 0; c < cols->n; c++) {
        const char *name = sqlite3_column_name(st, c);
        cols->names[c] = JS_NewAtom(ctx, name ? name : "");
    }
    return 0;
}

static void columns_free(JSContext *ctx, columns_t *cols)
{
    for (int c = 0; c < cols->n; c++) JS_FreeAtom(ctx, cols->names[c]);
    js_free(ctx, cols->names);
}

static JSValue row(JSContext *ctx, sqlite3_stmt *st, const columns_t *cols)
{
    JSValue o = JS_NewObjectProto(ctx, JS_NULL);
    if (JS_IsException(o)) return o;
    for (int c = 0; c < cols->n; c++) {
        JSValue v = column_value(ctx, st, c);
        if (JS_IsException(v)) {
            JS_FreeValue(ctx, o);
            return v;
        }
        JS_DefinePropertyValue(ctx, o, cols->names[c], v, JS_PROP_C_W_E);
    }
    return o;
}

// ---------------------------------------------------------------- natives

/** open(path, readOnly) */
static JSValue js_open(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    bool read_only = argc > 1 && JS_ToBool(ctx, argv[1]);
    sqlite3 *db = NULL;
    int flags = read_only ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE;
    int rc = sqlite3_open_v2(path, &db, flags, NULL);
    JS_FreeCString(ctx, path);
    if (rc != SQLITE_OK) {
        JSValue e = throw_sqlite(ctx, db, rc);
        sqlite3_close_v2(db);
        return e;
    }
    // node:sqlite's defaults: foreign keys enforced, no double-quoted string literals.
    sqlite3_db_config(db, SQLITE_DBCONFIG_ENABLE_FKEY, 1, NULL);
    sqlite3_db_config(db, SQLITE_DBCONFIG_DQS_DML, 0, NULL);
    sqlite3_db_config(db, SQLITE_DBCONFIG_DQS_DDL, 0, NULL);
    JSValue o = JS_NewObjectClass(ctx, s_db_class);
    db_t *d = js_mallocz(ctx, sizeof(*d));
    if (JS_IsException(o) || !d) {
        JS_FreeValue(ctx, o);
        js_free(ctx, d);
        sqlite3_close_v2(db);
        return JS_ThrowOutOfMemory(ctx);
    }
    d->db = db;
    d->refs = 1;
    JS_SetOpaque(o, d);
    return o;
}

/** close(db): finalizes its statements, then closes it */
static JSValue js_close(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    db_t *d = JS_GetOpaque(argv[0], s_db_class);
    if (d) db_close(d);
    return JS_UNDEFINED;
}

/** exec(db, sql) */
static JSValue js_exec(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    sqlite3 *db = db_of(ctx, argv[0]);
    if (!db) return JS_EXCEPTION;
    const char *sql = JS_ToCString(ctx, argv[1]);
    if (!sql) return JS_EXCEPTION;
    int rc = sqlite3_exec(db, sql, NULL, NULL, NULL);
    JS_FreeCString(ctx, sql);
    return rc == SQLITE_OK ? JS_UNDEFINED : throw_sqlite(ctx, db, rc);
}

/** prepare(db, sql) */
static JSValue js_prepare(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    sqlite3 *db = db_of(ctx, argv[0]);
    if (!db) return JS_EXCEPTION;
    db_t *d = JS_GetOpaque(argv[0], s_db_class);
    size_t len;
    const char *sql = JS_ToCStringLen(ctx, &len, argv[1]);
    if (!sql) return JS_EXCEPTION;
    sqlite3_stmt *st = NULL;
    int rc = sqlite3_prepare_v3(db, sql, (int)len, SQLITE_PREPARE_PERSISTENT, &st, NULL);
    JS_FreeCString(ctx, sql);
    if (rc != SQLITE_OK) return throw_sqlite(ctx, db, rc);
    JSValue o = JS_NewObjectClass(ctx, s_stmt_class);
    stmt_t *s = js_mallocz(ctx, sizeof(*s));
    if (JS_IsException(o) || !s) {
        JS_FreeValue(ctx, o);
        js_free(ctx, s);
        sqlite3_finalize(st);
        return JS_ThrowOutOfMemory(ctx);
    }
    s->st = st;
    s->owner = d;
    d->refs++;
    s->next = d->stmts;
    if (d->stmts) d->stmts->prev = s;
    d->stmts = s;
    JS_SetOpaque(o, s);
    return o;
}

/** run(stmt, named, anon): { changes, lastInsertRowid } */
static JSValue js_run(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    sqlite3_stmt *st = stmt_of(ctx, argv[0]);
    if (!st || bind_all(ctx, st, argv[1], argv[2])) return JS_EXCEPTION;
    sqlite3 *db = sqlite3_db_handle(st);
    int rc;
    while ((rc = sqlite3_step(st)) == SQLITE_ROW) {}
    if (rc != SQLITE_DONE) {
        JSValue e = throw_sqlite(ctx, db, rc);
        sqlite3_reset(st);
        return e;
    }
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "changes", JS_NewInt64(ctx, sqlite3_changes64(db)));
    JS_SetPropertyStr(ctx, o, "lastInsertRowid", JS_NewInt64(ctx, sqlite3_last_insert_rowid(db)));
    sqlite3_reset(st);
    return o;
}

/** get(stmt, named, anon): the first row, or undefined */
static JSValue js_get(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    sqlite3_stmt *st = stmt_of(ctx, argv[0]);
    if (!st || bind_all(ctx, st, argv[1], argv[2])) return JS_EXCEPTION;
    int rc = sqlite3_step(st);
    JSValue r;
    if (rc == SQLITE_ROW) {
        columns_t cols;
        if (columns_get(ctx, st, &cols)) {
            sqlite3_reset(st);
            return JS_ThrowOutOfMemory(ctx);
        }
        r = row(ctx, st, &cols);
        columns_free(ctx, &cols);
    } else if (rc == SQLITE_DONE) {
        r = JS_UNDEFINED;
    } else {
        r = throw_sqlite(ctx, sqlite3_db_handle(st), rc);
    }
    sqlite3_reset(st);
    return r;
}

/** all(stmt, named, anon): every row */
static JSValue js_all(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    sqlite3_stmt *st = stmt_of(ctx, argv[0]);
    if (!st || bind_all(ctx, st, argv[1], argv[2])) return JS_EXCEPTION;
    columns_t cols;
    if (columns_get(ctx, st, &cols)) {
        sqlite3_reset(st);
        return JS_ThrowOutOfMemory(ctx);
    }
    JSValue a = JS_NewArray(ctx);
    uint32_t i = 0;
    int rc;
    while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
        JSValue r = row(ctx, st, &cols);
        if (JS_IsException(r)) {
            JS_FreeValue(ctx, a);
            a = r;
            break;
        }
        JS_DefinePropertyValueUint32(ctx, a, i++, r, JS_PROP_C_W_E);
    }
    if (!JS_IsException(a) && rc != SQLITE_DONE) {
        JS_FreeValue(ctx, a);
        a = throw_sqlite(ctx, sqlite3_db_handle(st), rc);
    }
    columns_free(ctx, &cols);
    sqlite3_reset(st);
    return a;
}

/** iterStart(stmt, named, anon): binds, for iterNext to step through the rows */
static JSValue js_iter_start(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    sqlite3_stmt *st = stmt_of(ctx, argv[0]);
    if (!st || bind_all(ctx, st, argv[1], argv[2])) return JS_EXCEPTION;
    return JS_UNDEFINED;
}

/** iterNext(stmt): the next row, or undefined at the end (the statement is reset then) */
static JSValue js_iter_next(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    sqlite3_stmt *st = stmt_of(ctx, argv[0]);
    if (!st) return JS_EXCEPTION;
    int rc = sqlite3_step(st);
    if (rc == SQLITE_ROW) {
        columns_t cols;
        if (columns_get(ctx, st, &cols)) return JS_ThrowOutOfMemory(ctx);
        JSValue r = row(ctx, st, &cols);
        columns_free(ctx, &cols);
        if (JS_IsException(r)) sqlite3_reset(st);
        return r;
    }
    JSValue r = rc == SQLITE_DONE ? JS_UNDEFINED : throw_sqlite(ctx, sqlite3_db_handle(st), rc);
    sqlite3_reset(st);
    return r;
}

/** iterEnd(stmt): stops an iteration early */
static JSValue js_iter_end(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    stmt_t *s = JS_GetOpaque(argv[0], s_stmt_class);
    if (s && s->st) sqlite3_reset(s->st);
    return JS_UNDEFINED;
}

/** columns(stmt): the result's column names */
static JSValue js_columns(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    sqlite3_stmt *st = stmt_of(ctx, argv[0]);
    if (!st) return JS_EXCEPTION;
    JSValue a = JS_NewArray(ctx);
    for (int c = 0; c < sqlite3_column_count(st); c++) {
        const char *name = sqlite3_column_name(st, c);
        JS_DefinePropertyValueUint32(ctx, a, c, JS_NewString(ctx, name ? name : ""), JS_PROP_C_W_E);
    }
    return a;
}

/** backup(db, path): copies the whole database into a new file at path; returns its pages */
static JSValue js_backup(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    sqlite3 *src = db_of(ctx, argv[0]);
    if (!src) return JS_EXCEPTION;
    const char *path = JS_ToCString(ctx, argv[1]);
    if (!path) return JS_EXCEPTION;
    sqlite3 *dest = NULL;
    int rc = sqlite3_open_v2(path, &dest, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, NULL);
    JS_FreeCString(ctx, path);
    if (rc != SQLITE_OK) {
        JSValue e = throw_sqlite(ctx, dest, rc);
        sqlite3_close_v2(dest);
        return e;
    }
    sqlite3_backup *b = sqlite3_backup_init(dest, "main", src, "main");
    if (!b) {
        JSValue e = throw_sqlite(ctx, dest, sqlite3_errcode(dest));
        sqlite3_close_v2(dest);
        return e;
    }
    do {
        rc = sqlite3_backup_step(b, 256);
    } while (rc == SQLITE_OK || rc == SQLITE_BUSY || rc == SQLITE_LOCKED);
    int pages = sqlite3_backup_pagecount(b);
    int fin = sqlite3_backup_finish(b);
    JSValue r = rc == SQLITE_DONE && fin == SQLITE_OK ? JS_NewInt32(ctx, pages) : throw_sqlite(ctx, dest, rc == SQLITE_DONE ? fin : rc);
    sqlite3_close_v2(dest);
    return r;
}

// A backup a few pages at a time (backupStart, backupStep, backupFinish), so JavaScript can do other things between
// steps as Node's backup() lets it. Changes the hub makes meanwhile go into the copy too (same connection).
static JSClassID s_backup_class;

typedef struct {
    sqlite3_backup *b;
    sqlite3 *dest;
    db_t *src;
    int rc;  // the last step's result, or what went wrong
    int pages;
} backup_t;

static int backup_end(JSRuntime *rt, backup_t *k)
{
    if (k->b) {
        k->pages = sqlite3_backup_pagecount(k->b);
        int fin = sqlite3_backup_finish(k->b);
        if (k->rc == SQLITE_DONE && fin != SQLITE_OK) k->rc = fin;
        k->b = NULL;
    }
    if (k->src) {
        db_release(rt, k->src);
        k->src = NULL;
    }
    return k->rc;
}

static void backup_finalizer(JSRuntime *rt, JSValueConst v)
{
    backup_t *k = JS_GetOpaque(v, s_backup_class);
    if (!k) return;
    backup_end(rt, k);
    if (k->dest) sqlite3_close_v2(k->dest);
    js_free_rt(rt, k);
}

static const JSClassDef BACKUP_CLASS = {.class_name = "SQLiteBackup", .finalizer = backup_finalizer};

static JSValue js_backup_start(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    db_t *d = JS_GetOpaque(argv[0], s_db_class);
    if (!d || !d->db) return throw_typed(ctx, "ERR_INVALID_STATE", "database is not open");
    const char *path = JS_ToCString(ctx, argv[1]);
    if (!path) return JS_EXCEPTION;
    sqlite3 *dest = NULL;
    int rc = sqlite3_open_v2(path, &dest, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, NULL);
    JS_FreeCString(ctx, path);
    // A small cache: the copy goes to the card a little at each step, not all at the end (seconds of writing).
    if (rc == SQLITE_OK) sqlite3_exec(dest, "PRAGMA cache_size = 32", NULL, NULL, NULL);
    sqlite3_backup *b = rc == SQLITE_OK ? sqlite3_backup_init(dest, "main", d->db, "main") : NULL;
    if (!b) {
        JSValue e = throw_sqlite(ctx, dest, rc == SQLITE_OK ? sqlite3_errcode(dest) : rc);
        sqlite3_close_v2(dest);
        return e;
    }
    backup_t *k = js_mallocz(ctx, sizeof(*k));
    JSValue o = k ? JS_NewObjectClass(ctx, s_backup_class) : JS_EXCEPTION;
    if (JS_IsException(o)) {
        sqlite3_backup_finish(b);
        sqlite3_close_v2(dest);
        js_free(ctx, k);
        return JS_EXCEPTION;
    }
    k->b = b;
    k->dest = dest;
    k->src = d;
    k->rc = SQLITE_OK;
    d->refs++;
    JS_SetOpaque(o, k);
    return o;
}

/** backupStep(backup, pages): true once it's all copied. */
static JSValue js_backup_step(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    backup_t *k = JS_GetOpaque(argv[0], s_backup_class);
    int32_t pages = 64;
    if (!k) return throw_typed(ctx, "ERR_INVALID_ARG_TYPE", "not a backup");
    if (argc > 1) JS_ToInt32(ctx, &pages, argv[1]);
    if (!k->b) return JS_NewBool(ctx, true);
    if (!k->src || !k->src->db) {
        k->rc = SQLITE_MISUSE;
        return throw_typed(ctx, "ERR_INVALID_STATE", "database is not open");
    }
    k->rc = sqlite3_backup_step(k->b, pages);
    if (k->rc == SQLITE_DONE) return JS_NewBool(ctx, true);
    if (k->rc == SQLITE_OK || k->rc == SQLITE_BUSY || k->rc == SQLITE_LOCKED) return JS_NewBool(ctx, false);
    return throw_sqlite(ctx, k->dest, k->rc);
}

/** backupFinish(backup): the pages copied; throws if it didn't finish. */
static JSValue js_backup_finish(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    backup_t *k = JS_GetOpaque(argv[0], s_backup_class);
    if (!k) return throw_typed(ctx, "ERR_INVALID_ARG_TYPE", "not a backup");
    int rc = backup_end(JS_GetRuntime(ctx), k);
    JSValue r = rc == SQLITE_DONE ? JS_NewInt32(ctx, k->pages) : throw_sqlite(ctx, k->dest, rc == SQLITE_OK ? SQLITE_ABORT : rc);
    if (k->dest) sqlite3_close_v2(k->dest);
    k->dest = NULL;
    return r;
}

// ---------------------------------------------------------------- checking a file, on a task of its own

// PRAGMA quick_check reads the whole file (half a minute for a big one off the card): it runs on its own task and
// connection (read-only), and the engine carries on meanwhile, as a worker thread lets it on a Pi.
#define CHECK_ROWS_MAX 2048

typedef struct {
    char path[256];
    JSValue funcs[2];
    char rows[CHECK_ROWS_MAX];  // the result's rows, one per line
    int errcode;                // or what stopped it
    char error[160];
} check_t;

static void check_done(JSContext *ctx, void *arg)
{
    check_t *c = arg;
    JSValue result;
    if (c->errcode) {
        result = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, result, "message", JS_NewString(ctx, c->error));
        JS_SetPropertyStr(ctx, result, "errcode", JS_NewInt32(ctx, c->errcode));
    } else {
        result = JS_NewArray(ctx);
        uint32_t i = 0;
        for (char *line = c->rows, *end; *line; line = end + 1) {
            end = strchr(line, '\n');
            if (!end) break;
            JS_SetPropertyUint32(ctx, result, i++, JS_NewStringLen(ctx, line, end - line));
        }
    }
    JSValue r = JS_Call(ctx, c->funcs[0], JS_UNDEFINED, 1, &result);
    JS_FreeValue(ctx, r);
    JS_FreeValue(ctx, result);
    JS_FreeValue(ctx, c->funcs[0]);
    JS_FreeValue(ctx, c->funcs[1]);
    free(c);
}

static void check_task(void *arg)
{
    check_t *c = arg;
    sqlite3 *db = NULL;
    int rc = sqlite3_open_v2(c->path, &db, SQLITE_OPEN_READONLY, NULL);
    sqlite3_stmt *st = NULL;
    if (rc == SQLITE_OK) rc = sqlite3_prepare_v2(db, "PRAGMA quick_check", -1, &st, NULL);
    size_t used = 0;
    while (rc == SQLITE_OK && (rc = sqlite3_step(st)) == SQLITE_ROW) {
        const char *row = (const char *)sqlite3_column_text(st, 0);
        int n = snprintf(c->rows + used, sizeof(c->rows) - used, "%s\n", row ? row : "");
        if (n < 0 || used + n >= sizeof(c->rows)) break;
        used += n;
        rc = SQLITE_OK;
    }
    if (rc != SQLITE_OK && rc != SQLITE_DONE && rc != SQLITE_ROW) {
        c->errcode = db ? sqlite3_extended_errcode(db) : rc;
        snprintf(c->error, sizeof(c->error), "%s", db ? sqlite3_errmsg(db) : sqlite3_errstr(rc));
        if (!c->errcode) c->errcode = rc;
    }
    sqlite3_finalize(st);
    sqlite3_close_v2(db);
    // The engine's queue can be full for a moment: its promise must be settled, so keep trying.
    while (!js_host_post(check_done, c)) vTaskDelay(pdMS_TO_TICKS(100));
    vTaskDelete(NULL);
}

/** check(path): a promise for PRAGMA quick_check's rows, or { message, errcode } when it couldn't run. */
static JSValue js_check(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    check_t *c = calloc(1, sizeof(*c));
    if (!c) {
        JS_FreeCString(ctx, path);
        return JS_ThrowOutOfMemory(ctx);
    }
    snprintf(c->path, sizeof(c->path), "%s", path);
    JS_FreeCString(ctx, path);
    JSValue p = JS_NewPromiseCapability(ctx, c->funcs);
    if (JS_IsException(p)) {
        free(c);
        return p;
    }
    if (xTaskCreatePinnedToCore(check_task, "db-check", 12 * 1024, c, 2, NULL, tskNO_AFFINITY) != pdPASS) {
        JS_FreeValue(ctx, c->funcs[0]);
        JS_FreeValue(ctx, c->funcs[1]);
        JS_FreeValue(ctx, p);
        free(c);
        return JS_ThrowInternalError(ctx, "no memory to check the database");
    }
    return p;
}

static JSValue js_version(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    return JS_NewString(ctx, sqlite3_libversion());
}

static const JSCFunctionListEntry FUNCS[] = {
    JS_CFUNC_DEF("open", 2, js_open),
    JS_CFUNC_DEF("close", 1, js_close),
    JS_CFUNC_DEF("exec", 2, js_exec),
    JS_CFUNC_DEF("prepare", 2, js_prepare),
    JS_CFUNC_DEF("run", 3, js_run),
    JS_CFUNC_DEF("get", 3, js_get),
    JS_CFUNC_DEF("all", 3, js_all),
    JS_CFUNC_DEF("iterStart", 3, js_iter_start),
    JS_CFUNC_DEF("iterNext", 1, js_iter_next),
    JS_CFUNC_DEF("iterEnd", 1, js_iter_end),
    JS_CFUNC_DEF("columns", 1, js_columns),
    JS_CFUNC_DEF("backup", 2, js_backup),
    JS_CFUNC_DEF("backupStart", 2, js_backup_start),
    JS_CFUNC_DEF("backupStep", 2, js_backup_step),
    JS_CFUNC_DEF("backupFinish", 1, js_backup_finish),
    JS_CFUNC_DEF("check", 1, js_check),
    JS_CFUNC_DEF("version", 0, js_version),
};

void js_sqlite_install(JSContext *ctx)
{
    JSRuntime *rt = JS_GetRuntime(ctx);
    JS_NewClassID(rt, &s_db_class);
    JS_NewClass(rt, s_db_class, &DB_CLASS);
    JS_NewClassID(rt, &s_stmt_class);
    JS_NewClass(rt, s_stmt_class, &STMT_CLASS);
    JS_NewClassID(rt, &s_backup_class);
    JS_NewClass(rt, s_backup_class, &BACKUP_CLASS);
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyFunctionList(ctx, o, FUNCS, sizeof(FUNCS) / sizeof(FUNCS[0]));
    JS_SetPropertyStr(ctx, global, "__sqlite", o);
    JS_FreeValue(ctx, global);
}
