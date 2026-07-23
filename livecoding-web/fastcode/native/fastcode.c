// native/fastcode.c — the C side of this app (ESP32-S3).
//
// Compiles to fastcode.mpy, a MicroPython *dynamic native module*: it ships
// inside the app and loads at import time — no firmware rebuild, no
// reflashing. On the badge:   import fastcode
//
// Written against py/dynruntime.h — a small, stable subset of the
// MicroPython C API (ints, floats, strings, bytes, buffers, exceptions).

#include "py/dynruntime.h"

// add(a, b): the acceptance test of the whole pipeline. On the badge this
// runs as Xtensa machine code committed to internal RAM at import.
static mp_obj_t fastcode_add(mp_obj_t a_obj, mp_obj_t b_obj) {
    mp_int_t a = mp_obj_get_int(a_obj);
    mp_int_t b = mp_obj_get_int(b_obj);
    return mp_obj_new_int(a + b);
}
static MP_DEFINE_CONST_FUN_OBJ_2(fastcode_add_obj, fastcode_add);

// Called once at import: register everything the module exports.
mp_obj_t mpy_init(mp_obj_fun_bc_t *self, size_t n_args, size_t n_kw, mp_obj_t *args) {
    MP_DYNRUNTIME_INIT_ENTRY

    mp_store_global(MP_QSTR_add, MP_OBJ_FROM_PTR(&fastcode_add_obj));

    MP_DYNRUNTIME_INIT_EXIT
}
