/*
 * mpshim runtime: implements the mpshim natmod API (declared in
 * py/dynruntime.h) on top of the CPython C API.  This is the ONLY translation
 * unit that includes <Python.h>; the user's natmod .c never sees it.
 */
#define PY_SSIZE_T_CLEAN
#include <Python.h>
#include "py/dynruntime.h"
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <setjmp.h>

/* ---- globals ------------------------------------------------------------ */
const int mpshim_fun_sentinel = 0xC0FFEE;
const mp_obj_type_t mpshim_type_list  = { "list" };
const mp_obj_type_t mpshim_type_tuple = { "tuple" };
const mp_print_t mp_plat_print = { 0 };
void *mpshim_none = NULL, *mpshim_true = NULL, *mpshim_false = NULL;

const int mpshim_exc_ValueError = 0, mpshim_exc_TypeError = 0, mpshim_exc_RuntimeError = 0,
          mpshim_exc_IndexError = 0, mpshim_exc_KeyError = 0, mpshim_exc_NotImplementedError = 0,
          mpshim_exc_OverflowError = 0, mpshim_exc_OSError = 0, mpshim_exc_ZeroDivisionError = 0,
          mpshim_exc_Exception = 0;

static PyObject *exc_from_token(const void *t) {
    if (t == &mpshim_exc_ValueError)          return PyExc_ValueError;
    if (t == &mpshim_exc_TypeError)           return PyExc_TypeError;
    if (t == &mpshim_exc_RuntimeError)        return PyExc_RuntimeError;
    if (t == &mpshim_exc_IndexError)          return PyExc_IndexError;
    if (t == &mpshim_exc_KeyError)            return PyExc_KeyError;
    if (t == &mpshim_exc_NotImplementedError) return PyExc_NotImplementedError;
    if (t == &mpshim_exc_OverflowError)       return PyExc_OverflowError;
    if (t == &mpshim_exc_OSError)             return PyExc_OSError;
    if (t == &mpshim_exc_ZeroDivisionError)   return PyExc_ZeroDivisionError;
    if (t == &mpshim_exc_Exception)           return PyExc_Exception;
    return PyExc_RuntimeError;
}

/* ---- non-local exit for mp_raise_* -------------------------------------- */
static jmp_buf g_jb;
static int     g_jb_active = 0;

static MP_NORETURN void do_longjmp(void) {
    if (g_jb_active) { longjmp(g_jb, 1); }
    fprintf(stderr, "mpshim: raise with no active handler\n");
    abort();
}
MP_NORETURN void mpshim_raise_msg(const void *token, const char *msg) {
    if (!PyErr_Occurred()) { PyErr_SetString(exc_from_token(token), msg ? msg : ""); }
    do_longjmp();
}
MP_NORETURN void mpshim_raise_ValueError(const char *msg) {
    if (!PyErr_Occurred()) { PyErr_SetString(PyExc_ValueError, msg ? msg : ""); }
    do_longjmp();
}
MP_NORETURN void mpshim_raise_TypeError(const char *msg) {
    if (!PyErr_Occurred()) { PyErr_SetString(PyExc_TypeError, msg ? msg : ""); }
    do_longjmp();
}
MP_NORETURN void mpshim_raise_obj(mp_obj_t exc) {
    PyObject *e = (PyObject *)exc;
    if (!PyErr_Occurred()) { PyErr_SetObject((PyObject *)Py_TYPE(e), e); }
    do_longjmp();
}
/* propagate an already-set Python error (e.g. from a failed C-API call) */
static MP_NORETURN void propagate_pyerr(void) { do_longjmp(); }

/* ---- boundary conversion: mpshim value -> real PyObject (NEW ref) -------- */
static int is_fun(mp_obj_t o) {
    return o && *(const void **)o == (const void *)&mpshim_fun_sentinel;
}
static int is_fake(mp_obj_t o) {
    if (!o) { return 0; }
    const mp_obj_type_t *t = ((mp_obj_base_t *)o)->type;
    return t == &mpshim_type_list || t == &mpshim_type_tuple;
}
static PyObject *build_pycfunction(mpshim_fun_t *fn);

PyObject *mpshim_to_py(mp_obj_t o) {
    if (o == NULL) {
        if (!PyErr_Occurred()) { PyErr_SetString(PyExc_SystemError, "mpshim: NULL object"); }
        return NULL;
    }
    if (is_fun(o)) { return build_pycfunction((mpshim_fun_t *)o); }
    if (is_fake(o)) {
        const mp_obj_type_t *t = ((mp_obj_base_t *)o)->type;
        size_t len; mp_obj_t *items;
        if (t == &mpshim_type_list) {
            mp_obj_list_t *l = (mp_obj_list_t *)o; len = l->len; items = l->items;
            PyObject *py = PyList_New((Py_ssize_t)len);
            if (!py) { return NULL; }
            for (size_t i = 0; i < len; i++) {
                PyObject *it = mpshim_to_py(items[i]);
                if (!it) { Py_DECREF(py); return NULL; }
                PyList_SET_ITEM(py, (Py_ssize_t)i, it);
            }
            return py;
        } else {
            mp_obj_tuple_t *tp = (mp_obj_tuple_t *)o; len = tp->len; items = tp->items;
            PyObject *py = PyTuple_New((Py_ssize_t)len);
            if (!py) { return NULL; }
            for (size_t i = 0; i < len; i++) {
                PyObject *it = mpshim_to_py(items[i]);
                if (!it) { Py_DECREF(py); return NULL; }
                PyTuple_SET_ITEM(py, (Py_ssize_t)i, it);
            }
            return py;
        }
    }
    Py_INCREF((PyObject *)o);
    return (PyObject *)o;
}

/* ---- integers ----------------------------------------------------------- */
mp_obj_t mpshim_new_int(mp_int_t v) {
#ifdef MPSHIM_NAIVE_INT
    return (mp_obj_t)PyLong_FromLongLong((long long)v);
#else
    return (mp_obj_t)PyLong_FromLong((long)(int32_t)v);   /* long is 32-bit on wasm32 */
#endif
}
mp_obj_t mpshim_new_uint(mp_uint_t v) {
#ifdef MPSHIM_NAIVE_INT
    return (mp_obj_t)PyLong_FromUnsignedLongLong((unsigned long long)v);
#else
    return (mp_obj_t)PyLong_FromUnsignedLong((unsigned long)(uint32_t)v);
#endif
}
mp_int_t mpshim_get_int(mp_obj_t o) {
    PyObject *p = (PyObject *)o;
    if (PyBool_Check(p)) { return p == Py_True; }
    if (!PyLong_Check(p)) { mpshim_raise_TypeError("can't convert to int"); }
#ifdef MPSHIM_NAIVE_INT
    return (mp_int_t)PyLong_AsLongLong(p);
#else
    int overflow = 0;
    long v = PyLong_AsLongAndOverflow(p, &overflow);   /* 32-bit range on wasm32 */
    if (overflow) { mpshim_raise_msg(&mpshim_exc_OverflowError,
                                     "overflow converting long int to machine word"); }
    return (mp_int_t)(int32_t)v;
#endif
}
mp_uint_t mpshim_get_uint(mp_obj_t o) {
    PyObject *p = (PyObject *)o;
    if (PyBool_Check(p)) { return p == Py_True; }
    if (!PyLong_Check(p)) { mpshim_raise_TypeError("can't convert to int"); }
    unsigned long v = PyLong_AsUnsignedLongMask(p);    /* truncating */
    return (mp_uint_t)(uint32_t)v;
}

/* ---- float / bool / qstr ------------------------------------------------ */
mp_obj_t mpshim_new_float(mp_float_t v) { return (mp_obj_t)PyFloat_FromDouble((double)v); }
mp_float_t mpshim_get_float(mp_obj_t o) {
    double d = PyFloat_AsDouble((PyObject *)o);
    if (d == -1.0 && PyErr_Occurred()) { propagate_pyerr(); }
    return (mp_float_t)d;   /* narrows to float32 in the faithful build */
}
mp_obj_t mpshim_new_bool(int b) { PyObject *r = b ? Py_True : Py_False; Py_INCREF(r); return (mp_obj_t)r; }
int mpshim_is_true(mp_obj_t o) {
    int r = PyObject_IsTrue((PyObject *)o);
    if (r < 0) { propagate_pyerr(); }
    return r;
}
mp_obj_t mpshim_new_qstr(const char *s) { return (mp_obj_t)PyUnicode_FromString(s); }

/* ---- str / bytes / bytearray -------------------------------------------- */
mp_obj_t mpshim_new_str(const char *data, size_t len) {
    return (mp_obj_t)PyUnicode_FromStringAndSize(data, (Py_ssize_t)len);
}
mp_obj_t mpshim_new_bytes(const void *data, size_t len) {
    return (mp_obj_t)PyBytes_FromStringAndSize((const char *)data, (Py_ssize_t)len);
}
mp_obj_t mpshim_new_bytearray_by_ref(size_t n, void *items) {
    /* CPython has no zero-copy bytearray; copy (observably identical unless the
     * C later mutates `items` expecting aliasing -- see FINDINGS). */
    return (mp_obj_t)PyByteArray_FromStringAndSize((const char *)items, (Py_ssize_t)n);
}
void *mpshim_str_get_data(mp_obj_t o, size_t *len) {
    PyObject *p = (PyObject *)o;
    if (PyUnicode_Check(p)) {
        Py_ssize_t l = 0;
        const char *s = PyUnicode_AsUTF8AndSize(p, &l);
        if (!s) { propagate_pyerr(); }
        if (len) { *len = (size_t)l; }
        return (void *)s;
    }
    Py_buffer view;
    if (PyObject_GetBuffer(p, &view, PyBUF_SIMPLE) != 0) { propagate_pyerr(); }
    void *buf = view.buf;
    if (len) { *len = (size_t)view.len; }
    PyBuffer_Release(&view);   /* CPython keeps the memory alive via the object */
    return buf;
}

/* ---- list / tuple (fake heap objects, converted at the boundary) -------- */
mp_obj_t mpshim_new_list(size_t n, mp_obj_t *items) {
    mp_obj_list_t *l = (mp_obj_list_t *)malloc(sizeof(mp_obj_list_t));
    l->base.type = &mpshim_type_list; l->alloc = n ? n : 1; l->len = n;
    l->items = (mp_obj_t *)malloc(sizeof(mp_obj_t) * l->alloc);
    for (size_t i = 0; i < n; i++) { l->items[i] = items ? items[i] : mpshim_none; }
    return (mp_obj_t)l;
}
mp_obj_t mpshim_new_tuple(size_t n, mp_obj_t *items) {
    mp_obj_tuple_t *t = (mp_obj_tuple_t *)malloc(sizeof(mp_obj_tuple_t));
    t->base.type = &mpshim_type_tuple; t->len = n;
    t->items = (mp_obj_t *)malloc(sizeof(mp_obj_t) * (n ? n : 1));
    for (size_t i = 0; i < n; i++) { t->items[i] = items ? items[i] : mpshim_none; }
    return (mp_obj_t)t;
}
void mpshim_get_array(mp_obj_t o, size_t *len, mp_obj_t **items) {
    mp_obj_base_t *b = (mp_obj_base_t *)o;
    if (is_fake(o) && b->type == &mpshim_type_list) {
        mp_obj_list_t *l = (mp_obj_list_t *)o; *len = l->len; *items = l->items;
    } else if (is_fake(o) && b->type == &mpshim_type_tuple) {
        mp_obj_tuple_t *t = (mp_obj_tuple_t *)o; *len = t->len; *items = t->items;
    } else {
        mpshim_raise_TypeError("expected tuple/list");
    }
}

/* ---- memory / printing -------------------------------------------------- */
void *mpshim_malloc(size_t n) {
    void *p = calloc(1, n ? n : 1);
    if (!p) { mpshim_raise_msg(&mpshim_exc_Exception, "memory allocation failed"); }
    return p;
}
int mpshim_printf(const void *env, const char *fmt, ...) {
    (void)env;
    va_list ap; va_start(ap, fmt);
    int r = vfprintf(stdout, fmt, ap);
    va_end(ap); fflush(stdout);
    return r;
}

/* ---- buffer protocol ---------------------------------------------------- */
#define MPSHIM_MAX_BUFS 64
static Py_buffer g_bufs[MPSHIM_MAX_BUFS];
static int g_buf_top = 0;
static int  buf_enter(void) { return g_buf_top; }
static void buf_exit(int mark) { while (g_buf_top > mark) { PyBuffer_Release(&g_bufs[--g_buf_top]); } }

int mpshim_get_buffer(mp_obj_t o, mp_buffer_info_t *bufinfo, unsigned flags) {
    int getflags = (flags & MP_BUFFER_WRITE) ? PyBUF_WRITABLE : PyBUF_SIMPLE;
    if (g_buf_top >= MPSHIM_MAX_BUFS) {
        if (flags & MP_BUFFER_RAISE_IF_UNSUPPORTED) { mpshim_raise_msg(&mpshim_exc_RuntimeError, "too many buffers"); }
        return 0;
    }
    Py_buffer *view = &g_bufs[g_buf_top];
    if (PyObject_GetBuffer((PyObject *)o, view, getflags) != 0) {
        if (flags & MP_BUFFER_RAISE_IF_UNSUPPORTED) { propagate_pyerr(); }  /* PyErr set by GetBuffer */
        PyErr_Clear();
        return 0;
    }
    g_buf_top++;
    bufinfo->buf = view->buf; bufinfo->len = (size_t)view->len; bufinfo->typecode = 'B';
    return 1;
}

/* ---- module globals store / load ---------------------------------------- */
static PyObject *g_current_module = NULL;

void mp_store_global(qstr name, mp_obj_t obj) {
    PyObject *py = is_fun(obj) ? build_pycfunction((mpshim_fun_t *)obj) : mpshim_to_py(obj);
    if (!py) { propagate_pyerr(); }
    if (g_current_module == NULL) { Py_DECREF(py); mpshim_raise_msg(&mpshim_exc_RuntimeError, "no module"); }
    if (PyObject_SetAttrString(g_current_module, name, py) != 0) { Py_DECREF(py); propagate_pyerr(); }
    Py_DECREF(py);
}
mp_obj_t mp_load_global(qstr name) {
    PyObject *v = NULL;
    if (g_current_module) { v = PyObject_GetAttrString(g_current_module, name); }
    if (!v) { PyErr_Clear(); PyObject *bi = PyImport_AddModule("builtins");
              if (bi) { v = PyObject_GetAttrString(bi, name); } }
    if (!v) { mpshim_raise_msg(&mpshim_exc_Exception, "name not found"); }
    return (mp_obj_t)v;
}
mp_obj_t mp_load_name(qstr name) { return mp_load_global(name); }

/* ---- trampoline --------------------------------------------------------- */
static mp_obj_t dispatch(mpshim_fun_t *fn, PyObject *args) {
    Py_ssize_t n = PyTuple_GET_SIZE(args);
    switch (fn->kind) {
        case MPSHIM_K_0:
            if (n != 0) { mpshim_raise_TypeError("function takes no arguments"); }
            return ((mp_obj_t (*)(void))fn->cfun)();
        case MPSHIM_K_1:
            if (n != 1) { mpshim_raise_TypeError("function takes 1 argument"); }
            return ((mp_obj_t (*)(mp_obj_t))fn->cfun)((mp_obj_t)PyTuple_GET_ITEM(args, 0));
        case MPSHIM_K_2:
            if (n != 2) { mpshim_raise_TypeError("function takes 2 arguments"); }
            return ((mp_obj_t (*)(mp_obj_t, mp_obj_t))fn->cfun)(
                (mp_obj_t)PyTuple_GET_ITEM(args, 0), (mp_obj_t)PyTuple_GET_ITEM(args, 1));
        case MPSHIM_K_3:
            if (n != 3) { mpshim_raise_TypeError("function takes 3 arguments"); }
            return ((mp_obj_t (*)(mp_obj_t, mp_obj_t, mp_obj_t))fn->cfun)(
                (mp_obj_t)PyTuple_GET_ITEM(args, 0), (mp_obj_t)PyTuple_GET_ITEM(args, 1),
                (mp_obj_t)PyTuple_GET_ITEM(args, 2));
        default: {
            if (n < fn->n_min || n > fn->n_max) { mpshim_raise_TypeError("wrong number of arguments"); }
            mp_obj_t sbuf[8];
            mp_obj_t *argv = (n <= 8) ? sbuf : (mp_obj_t *)malloc(sizeof(mp_obj_t) * n);
            for (Py_ssize_t i = 0; i < n; i++) { argv[i] = (mp_obj_t)PyTuple_GET_ITEM(args, i); }
            mp_obj_t r = ((mp_obj_t (*)(size_t, const mp_obj_t *))fn->cfun)((size_t)n, argv);
            if (argv != sbuf) { free(argv); }
            return r;
        }
    }
}

static PyObject *trampoline(PyObject *self, PyObject *args, PyObject *kwargs) {
    (void)kwargs;   /* mp_arg_parse_all KW parsing not implemented (see FINDINGS) */
    mpshim_fun_t *fn = (mpshim_fun_t *)PyCapsule_GetPointer(self, "mpshim_fun");
    if (!fn) { return NULL; }

    jmp_buf saved; int saved_active = g_jb_active;
    memcpy(&saved, &g_jb, sizeof(jmp_buf));
    int mark = buf_enter();

    PyObject *result;
    g_jb_active = 1;
    if (setjmp(g_jb) == 0) {
        result = mpshim_to_py(dispatch(fn, args));
    } else {
        result = NULL;   /* Python exception already set */
    }

    buf_exit(mark);
    memcpy(&g_jb, &saved, sizeof(jmp_buf));
    g_jb_active = saved_active;
    return result;
}

static PyObject *build_pycfunction(mpshim_fun_t *fn) {
    PyMethodDef *md = (PyMethodDef *)calloc(1, sizeof(PyMethodDef));
    md->ml_name = fn->name ? fn->name : "mpshim_fn";
    md->ml_meth = (PyCFunction)(void *)trampoline;
    md->ml_flags = METH_VARARGS | METH_KEYWORDS;
    PyObject *cap = PyCapsule_New(fn, "mpshim_fun", NULL);
    if (!cap) { return NULL; }
    PyObject *cf = PyCFunction_NewEx(md, cap, g_current_module);
    Py_DECREF(cap);
    return cf;
}

/* ---- module init -------------------------------------------------------- */
PyObject *mpshim_init_module(struct PyModuleDef *def, mpshim_initfn_t initfn) {
    PyObject *m = PyModule_Create(def);
    if (!m) { return NULL; }

    mpshim_none = (void *)Py_None;
    mpshim_true = (void *)Py_True;
    mpshim_false = (void *)Py_False;

    PyObject *prev = g_current_module;
    g_current_module = m;
    jmp_buf saved; int saved_active = g_jb_active;
    memcpy(&saved, &g_jb, sizeof(jmp_buf));

    int ok = 1;
    g_jb_active = 1;
    if (setjmp(g_jb) == 0) {
        initfn((mp_obj_fun_bc_t *)NULL, 0, 0, (mp_obj_t *)NULL);
    } else {
        ok = 0;
    }

    memcpy(&g_jb, &saved, sizeof(jmp_buf));
    g_jb_active = saved_active;
    g_current_module = prev;
    if (!ok) { Py_DECREF(m); return NULL; }
    return m;
}
