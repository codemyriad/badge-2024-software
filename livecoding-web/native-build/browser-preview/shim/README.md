# The preview shim

`py/dynruntime.h` + `mpshim_runtime.c` reimplement MicroPython's dynamic
native-module API (the surface a natmod is allowed to touch) on top of the
CPython C API, so a user's UNCHANGED `native/<mod>.c` compiles to a
Pyodide-loadable WebAssembly extension and runs — as real compiled C — in
the editor's live preview. Integers are 32-bit (wasm32 `mp_int_t`), matching
the ESP32, so overflow and the whole API behave exactly as on hardware.

This is the source of truth for the shim; it is packaged into the browser
toolchain bundle (`toolchains/mpy-preview-v1/preview-sysroot.tar.gz`, under
`shim/`) that `web/src/preview-worker.js` compiles against. Un-shimmable
facilities (defining new MicroPython object types; raw tagged-pointer /
`mp_obj_base_t` access) are outside the supported API and rejected by the
editor. See `../README.md` for the full pipeline.
