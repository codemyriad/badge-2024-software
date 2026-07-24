// native/fastcode.c — the C behind this app. Called from Python as:
//
//     import fastcode
//     fastcode.add(20, 22)     # -> 42
//
// Adding a function is two steps: write it, then register it in mpy_init()
// at the bottom. Values cross the boundary as mp_obj_t; the mp_* helpers
// convert to and from C. You have ints (32-bit, like the badge), floats,
// str, bytes, buffers and exceptions — see the ? panel for the whole list.

#include "py/dynruntime.h"

// Step 1 — the function. Args arrive as mp_obj_t; unwrap to C, do the work,
// wrap the result back up.
static mp_obj_t fastcode_add(mp_obj_t a_obj, mp_obj_t b_obj) {
    mp_int_t a = mp_obj_get_int(a_obj);   // Python int -> C int
    mp_int_t b = mp_obj_get_int(b_obj);
    return mp_obj_new_int(a + b);         // C int -> Python int
}
// Make it callable from Python. The _2 is how many arguments it takes
// (there's _0, _1, _2, _3, and _VAR for a variable number).
static MP_DEFINE_CONST_FUN_OBJ_2(fastcode_add_obj, fastcode_add);

// Step 2 — mpy_init() runs once, when Python imports the module. Keep the
// ENTRY/EXIT lines and the signature exactly as-is (that's the required
// frame). In between, add one line per function you want to expose:
//     mp_store_global(MP_QSTR_<python_name>, MP_OBJ_FROM_PTR(&<your_obj>));
mp_obj_t mpy_init(mp_obj_fun_bc_t *self, size_t n_args, size_t n_kw, mp_obj_t *args) {
    MP_DYNRUNTIME_INIT_ENTRY

    // exposes it as fastcode.add
    mp_store_global(MP_QSTR_add, MP_OBJ_FROM_PTR(&fastcode_add_obj));

    MP_DYNRUNTIME_INIT_EXIT
}
