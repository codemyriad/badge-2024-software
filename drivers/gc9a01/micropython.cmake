# Create an INTERFACE library for our C module.
add_library(usermod_display INTERFACE)

# Add our source files to the lib
target_sources(usermod_display INTERFACE
    ${CMAKE_CURRENT_LIST_DIR}/display.c
    ${CMAKE_CURRENT_LIST_DIR}/mp_uctx.c
    
)

target_include_directories(usermod_display INTERFACE
    ${CMAKE_CURRENT_LIST_DIR}
    # MicroPython's qstr preprocessing pass compiles usermod sources with
    # only these include dirs (IDF component paths are not propagated
    # there since the 1.28 build system), so name our header deps directly.
    ${CMAKE_CURRENT_LIST_DIR}/../../components/ctx
    ${CMAKE_CURRENT_LIST_DIR}/../../components/ctx/fonts
    ${CMAKE_CURRENT_LIST_DIR}/../../components/st3m
    ${CMAKE_CURRENT_LIST_DIR}/../../components/flow3r_bsp
)

# Link our INTERFACE library to the usermod target.
target_link_libraries(usermod INTERFACE usermod_display)
