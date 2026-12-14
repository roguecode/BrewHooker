cmake_minimum_required(VERSION 3.16)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(rapthooker_hub)

# QuickJS passes an int32_t/uint32_t as int * in places (the string iterator's index, for one). int32_t is long on
# this toolchain, so with strict aliasing the compiler can drop those writes: the string iterator never moves on.
idf_component_get_property(quickjs espressif__quickjs-ng COMPONENT_LIB)
target_compile_options(${quickjs} PRIVATE -fno-strict-aliasing)
