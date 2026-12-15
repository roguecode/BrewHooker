cmake_minimum_required(VERSION 3.16)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)

# ThorVG (pictures for screens) is built without threads, whose tasks each hold a mutex and a condition variable in
# internal RAM. Its build still asks the linker for a pthread library: an empty one, made here.
file(WRITE "${CMAKE_BINARY_DIR}/no-pthread/libpthread.a" "!<arch>\n")
string(APPEND CMAKE_EXE_LINKER_FLAGS " -L${CMAKE_BINARY_DIR}/no-pthread")
project(rapthooker_hub)

# QuickJS passes an int32_t/uint32_t as int * in places (the string iterator's index, for one). int32_t is long on
# this toolchain, so with strict aliasing the compiler can drop those writes: the string iterator never moves on.
idf_component_get_property(quickjs espressif__quickjs-ng COMPONENT_LIB)
target_compile_options(${quickjs} PRIVATE -fno-strict-aliasing)
