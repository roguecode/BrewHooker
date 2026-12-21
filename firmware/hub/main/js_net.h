// TCP and TLS connections for the hub's JavaScript (`__net`): see js_net.c.
#pragma once

#include "quickjs.h"

void js_net_install(JSContext *ctx);
