/*
 * mpshim: a drop-in replacement for MicroPython's py/dynruntime.h that
 * reimplements the dynamic-native-module ("natmod") API on the CPython C API.
 * A badge C module written UNCHANGED against MicroPython's py/dynruntime.h
 * compiles against this header and links as a CPython extension module
 * (loadable in Pyodide / CPython-in-wasm).
 *
 * IMPORTANT: this header is deliberately Python.h-FREE.  The user's natmod .c
 * sees only opaque types and mpshim_* function declarations -- exactly like the
 * real dynruntime.h routes everything through mp_fun_table.  Pulling <Python.h>
 * into the user translation unit would drag in libc (unistd.h etc.) whose
 * symbols (access, read, write, ...) collide with natmod function names.  All
 * CPython C-API use lives in mpshim_runtime.c.
 *
 * Fidelity target: MicroPython v1.28.0, xtensawin (esp32):
 *   REPR_A, 32-bit machine word => mp_int_t = int32; small-int max = 2^30-1;
 *   MICROPY_FLOAT_IMPL_FLOAT (single precision).
 */
#ifndef MPSHIM_DYNRUNTIME_H
#define MPSHIM_DYNRUNTIME_H

#include <stdint.h>
#include <stddef.h>
#include <string.h>

/* ---- scalar types ------------------------------------------------------- */
typedef unsigned char byte;
typedef void *mp_obj_t;              /* really a PyObject*, opaque to user code */
typedef const void *mp_const_obj_t;
typedef const char *qstr;            /* a qstr is simply its C string here      */

#ifdef MPSHIM_NAIVE_INT
typedef long long mp_int_t;
typedef unsigned long long mp_uint_t;
#else
typedef int32_t mp_int_t;            /* badge machine word */
typedef uint32_t mp_uint_t;
#endif

#ifdef MPSHIM_NAIVE_FLOAT
typedef double mp_float_t;
#else
typedef float mp_float_t;            /* badge float impl = single precision */
#endif

#define MP_SMALL_INT_MAX ((mp_int_t)1073741823)      /* 2^30 - 1 */
#define MP_SMALL_INT_MIN ((mp_int_t)(-1073741824))   /* -2^30    */

#ifndef MP_NORETURN
#define MP_NORETURN _Noreturn
#endif
#define MP_ARRAY_SIZE(a) (sizeof(a) / sizeof((a)[0]))
#define MP_ERROR_TEXT(s) (s)

/* ---- object-model stand-ins --------------------------------------------- */
typedef struct _mp_obj_type_t { const char *name; } mp_obj_type_t;
typedef struct _mp_obj_base_t { const mp_obj_type_t *type; } mp_obj_base_t;
typedef struct _mp_obj_fun_bc_t mp_obj_fun_bc_t;     /* opaque self */

typedef struct _mp_obj_tuple_t { mp_obj_base_t base; size_t len; mp_obj_t *items; } mp_obj_tuple_t;
typedef struct _mp_obj_list_t  { mp_obj_base_t base; size_t alloc; size_t len; mp_obj_t *items; } mp_obj_list_t;
extern const mp_obj_type_t mpshim_type_list;
extern const mp_obj_type_t mpshim_type_tuple;
#define mp_type_list  (mpshim_type_list)
#define mp_type_tuple (mpshim_type_tuple)

#define MP_OBJ_FROM_PTR(p) ((mp_obj_t)(void *)(p))
#define MP_OBJ_TO_PTR(o)   ((void *)(o))
#define MP_OBJ_NULL        ((mp_obj_t)0)

/* ---- constants (bound at module-init, before any user code runs) -------- */
extern void *mpshim_none;
extern void *mpshim_true;
extern void *mpshim_false;
#define mp_const_none  (mpshim_none)
#define mp_const_true  (mpshim_true)
#define mp_const_false (mpshim_false)

/* ---- function-object descriptor ----------------------------------------- */
extern const int mpshim_fun_sentinel;
typedef struct {
    const void *sentinel;
    int kind;
    int n_min, n_max;
    void *cfun;
    const char *name;
} mpshim_fun_t;
enum { MPSHIM_K_0, MPSHIM_K_1, MPSHIM_K_2, MPSHIM_K_3, MPSHIM_K_VAR, MPSHIM_K_KW };

#define MPSHIM_DEF(name, kind, mn, mx, fn) \
    const mpshim_fun_t name = { &mpshim_fun_sentinel, (kind), (mn), (mx), (void *)(fn), #fn }
#define MP_DEFINE_CONST_FUN_OBJ_0(name, fn)  MPSHIM_DEF(name, MPSHIM_K_0, 0, 0, fn)
#define MP_DEFINE_CONST_FUN_OBJ_1(name, fn)  MPSHIM_DEF(name, MPSHIM_K_1, 1, 1, fn)
#define MP_DEFINE_CONST_FUN_OBJ_2(name, fn)  MPSHIM_DEF(name, MPSHIM_K_2, 2, 2, fn)
#define MP_DEFINE_CONST_FUN_OBJ_3(name, fn)  MPSHIM_DEF(name, MPSHIM_K_3, 3, 3, fn)
#define MP_DEFINE_CONST_FUN_OBJ_VAR(name, mn, fn)             MPSHIM_DEF(name, MPSHIM_K_VAR, (mn), 0x7fff, fn)
#define MP_DEFINE_CONST_FUN_OBJ_VAR_BETWEEN(name, mn, mx, fn) MPSHIM_DEF(name, MPSHIM_K_VAR, (mn), (mx), fn)
#define MP_DEFINE_CONST_FUN_OBJ_KW(name, mn, fn)              MPSHIM_DEF(name, MPSHIM_K_KW, (mn), 0x7fff, fn)

/* ---- runtime entry points (implemented on CPython in mpshim_runtime.c) --- */
void      mp_store_global(qstr name, mp_obj_t obj);
mp_obj_t  mp_load_global(qstr name);
mp_obj_t  mp_load_name(qstr name);

mp_obj_t  mpshim_new_int(mp_int_t v);
mp_obj_t  mpshim_new_uint(mp_uint_t v);
mp_int_t  mpshim_get_int(mp_obj_t o);
mp_uint_t mpshim_get_uint(mp_obj_t o);
mp_obj_t  mpshim_new_qstr(const char *s);
mp_obj_t  mpshim_new_bool(int b);
int       mpshim_is_true(mp_obj_t o);

mp_obj_t  mpshim_new_float(mp_float_t v);
mp_float_t mpshim_get_float(mp_obj_t o);

mp_obj_t  mpshim_new_str(const char *data, size_t len);
mp_obj_t  mpshim_new_bytes(const void *data, size_t len);
mp_obj_t  mpshim_new_bytearray_by_ref(size_t n, void *items);
void     *mpshim_str_get_data(mp_obj_t o, size_t *len);

mp_obj_t  mpshim_new_list(size_t n, mp_obj_t *items);
mp_obj_t  mpshim_new_tuple(size_t n, mp_obj_t *items);
void      mpshim_get_array(mp_obj_t o, size_t *len, mp_obj_t **items);

void     *mpshim_malloc(size_t n);
int       mpshim_printf(const void *env, const char *fmt, ...);

MP_NORETURN void mpshim_raise_ValueError(const char *msg);
MP_NORETURN void mpshim_raise_TypeError(const char *msg);
MP_NORETURN void mpshim_raise_msg(const void *type_token, const char *msg);
MP_NORETURN void mpshim_raise_obj(mp_obj_t exc);

/* exception type tokens (addresses map to PyExc_* in the runtime) */
extern const int mpshim_exc_ValueError;
extern const int mpshim_exc_TypeError;
extern const int mpshim_exc_RuntimeError;
extern const int mpshim_exc_IndexError;
extern const int mpshim_exc_KeyError;
extern const int mpshim_exc_NotImplementedError;
extern const int mpshim_exc_OverflowError;
extern const int mpshim_exc_OSError;
extern const int mpshim_exc_ZeroDivisionError;
extern const int mpshim_exc_Exception;
#define mp_type_ValueError          mpshim_exc_ValueError
#define mp_type_TypeError           mpshim_exc_TypeError
#define mp_type_RuntimeError        mpshim_exc_RuntimeError
#define mp_type_IndexError          mpshim_exc_IndexError
#define mp_type_KeyError            mpshim_exc_KeyError
#define mp_type_NotImplementedError mpshim_exc_NotImplementedError
#define mp_type_OverflowError       mpshim_exc_OverflowError
#define mp_type_OSError             mpshim_exc_OSError
#define mp_type_ZeroDivisionError   mpshim_exc_ZeroDivisionError
#define mp_type_Exception           mpshim_exc_Exception

/* ---- integer / float / bool convenience macros -------------------------- */
#define mp_obj_new_int(i)           (mpshim_new_int((mp_int_t)(i)))
#define mp_obj_new_int_from_uint(i) (mpshim_new_uint((mp_uint_t)(i)))
#define mp_obj_get_int(o)           (mpshim_get_int((o)))
#define mp_obj_get_int_truncated(o) (mpshim_get_uint((o)))
#define MP_OBJ_NEW_SMALL_INT(x)     (mpshim_new_int((mp_int_t)(x)))
#define MP_OBJ_NEW_QSTR(q)          (mpshim_new_qstr((q)))
#define mp_obj_new_bool(b)          (mpshim_new_bool((b)))
#define mp_obj_is_true(o)           (mpshim_is_true((o)))

#define mp_obj_new_float(f)         (mpshim_new_float((mp_float_t)(f)))
#define mp_obj_new_float_from_f(f)  (mpshim_new_float((mp_float_t)(f)))
#define mp_obj_new_float_from_d(d)  (mpshim_new_float((mp_float_t)(d)))
#define mp_obj_get_float(o)         (mpshim_get_float((o)))
#define mp_obj_get_float_to_f(o)    ((float)mpshim_get_float((o)))
#define mp_obj_get_float_to_d(o)    ((double)mpshim_get_float((o)))

/* ---- str / bytes / buffers ---------------------------------------------- */
#define mp_obj_new_str(data, len)   (mpshim_new_str((data), (len)))
#define mp_obj_new_bytes(data, len) (mpshim_new_bytes((data), (len)))
#define mp_obj_new_bytearray_by_ref(n, items) (mpshim_new_bytearray_by_ref((n), (items)))
#define mp_obj_str_get_data(o, len) (mpshim_str_get_data((o), (len)))
#define mp_obj_str_get_str(o)       ((const char *)mpshim_str_get_data((o), NULL))

typedef struct _mp_buffer_info_t { void *buf; size_t len; int typecode; } mp_buffer_info_t;
#define MP_BUFFER_READ  (1)
#define MP_BUFFER_WRITE (2)
#define MP_BUFFER_RW    (MP_BUFFER_READ | MP_BUFFER_WRITE)
#define MP_BUFFER_RAISE_IF_UNSUPPORTED (4)
int mpshim_get_buffer(mp_obj_t o, mp_buffer_info_t *bufinfo, unsigned flags);
#define mp_get_buffer(o, bi, fl)       (mpshim_get_buffer((o), (bi), (fl)))
#define mp_get_buffer_raise(o, bi, fl) (mpshim_get_buffer((o), (bi), (fl) | MP_BUFFER_RAISE_IF_UNSUPPORTED))

/* ---- containers --------------------------------------------------------- */
#define mp_obj_new_list(n, items)  (mpshim_new_list((n), (items)))
#define mp_obj_new_tuple(n, items) (mpshim_new_tuple((n), (items)))
#define mp_obj_get_array(o, len, items) (mpshim_get_array((o), (len), (items)))

/* ---- memory / printing -------------------------------------------------- */
#define m_new(type, num)      ((type *)mpshim_malloc(sizeof(type) * (num)))
#define m_new0(type, num)     ((type *)mpshim_malloc(sizeof(type) * (num)))
#define m_new_obj(type)       ((type *)mpshim_malloc(sizeof(type)))
#define m_malloc(n)           (mpshim_malloc((n)))
#define m_free(p)             ((void)(p))
#define m_del(type, ptr, num) ((void)(ptr))
#define m_del_obj(type, ptr)  ((void)(ptr))

typedef struct _mp_print_t { int dummy; } mp_print_t;
extern const mp_print_t mp_plat_print;
#define mp_printf(p, ...) (mpshim_printf((const void *)(p), __VA_ARGS__))

/* ---- exception raise macros --------------------------------------------- */
#define mp_raise_msg(type, msg)           (mpshim_raise_msg(&(type), (msg)))
#define mp_raise_ValueError(msg)          (mpshim_raise_ValueError((msg)))
#define mp_raise_TypeError(msg)           (mpshim_raise_TypeError((msg)))
#define mp_raise_NotImplementedError(msg) (mpshim_raise_msg(&mpshim_exc_NotImplementedError, (msg)))
#define mp_raise_OSError(er)              (mpshim_raise_msg(&mpshim_exc_OSError, "OSError"))
#define nlr_raise(o)                      (mpshim_raise_obj((o)))

/* ---- module init entry/exit --------------------------------------------- */
#define MP_DYNRUNTIME_INIT_ENTRY \
    do { (void)self; (void)n_args; (void)n_kw; (void)args; } while (0);
#define MP_DYNRUNTIME_INIT_EXIT \
    return mp_const_none;

typedef mp_obj_t (*mpshim_initfn_t)(mp_obj_fun_bc_t *, size_t, size_t, mp_obj_t *);

#endif /* MPSHIM_DYNRUNTIME_H */
