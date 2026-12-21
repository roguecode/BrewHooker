#pragma once

#include "quickjs.h"

/**
 * Adds `__node` to the engine: hashing, random bytes and files, for the node:crypto, node:fs and node:path stand-ins
 * in js/node (the hub's code imports those modules).
 */
void js_node_install(JSContext *ctx);
