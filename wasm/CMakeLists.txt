# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 thenetworkinglab
# Emscripten build of libgeist plus the BOO Reader Embind wrapper.
#
#   emcmake cmake -S wasm -B wasm/build
#   cmake --build wasm/build
#
# Produces geist.mjs + geist.wasm (an ES module factory) in wasm/build/.
cmake_minimum_required(VERSION 3.20)
project(geist_wasm CXX)

if(NOT EMSCRIPTEN)
  message(FATAL_ERROR "Configure with emcmake: emcmake cmake -S wasm -B wasm/build")
endif()

set(GEIST_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../geist" CACHE PATH "Geist checkout")
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release CACHE STRING "" FORCE)
endif()
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Take the library's source list from Geist's own CMakeLists.txt, so an
# upstream pull that adds or renames a file needs no change here.
file(READ "${GEIST_DIR}/CMakeLists.txt" _geist_cmake)
string(REGEX MATCH "set\\(GEIST_SOURCES([^)]*)\\)" _m "${_geist_cmake}")
if(NOT _m)
  message(FATAL_ERROR "could not find set(GEIST_SOURCES ...) in ${GEIST_DIR}/CMakeLists.txt")
endif()
string(REGEX REPLACE "#[^\n]*" "" _list "${CMAKE_MATCH_1}")
string(REGEX MATCHALL "src/[^ \t\r\n]+\\.cpp" _rel "${_list}")
set(GEIST_SOURCES "")
foreach(f ${_rel})
  list(APPEND GEIST_SOURCES "${GEIST_DIR}/${f}")
endforeach()
list(LENGTH GEIST_SOURCES _n)
message(STATUS "libgeist sources: ${_n}")

# Version strings, the way Geist's build sets them.
string(REGEX MATCH "project\\(libgeist[^)]*VERSION ([0-9.]+)" _v "${_geist_cmake}")
set(GEIST_VERSION "${CMAKE_MATCH_1}")
execute_process(COMMAND git -C "${GEIST_DIR}" describe --tags --always --dirty
  OUTPUT_VARIABLE GEIST_REV OUTPUT_STRIP_TRAILING_WHITESPACE ERROR_QUIET)
if(NOT GEIST_REV)
  set(GEIST_REV unknown)
endif()
message(STATUS "libgeist ${GEIST_VERSION} (${GEIST_REV})")

set(PORTS "-sUSE_LIBPNG=1" "-sUSE_GIFLIB=1" "-sUSE_ZLIB=1")
set(EH "-fwasm-exceptions")

add_library(geist_static STATIC ${GEIST_SOURCES})
target_include_directories(geist_static PUBLIC "${GEIST_DIR}/src")
target_compile_definitions(geist_static
  PUBLIC GEIST_STATIC
  PRIVATE GEIST_LIBRARY_VERSION="${GEIST_VERSION}"
          GEIST_LIBRARY_REVISION="${GEIST_REV}")
target_compile_options(geist_static PRIVATE ${PORTS} ${EH})

add_executable(geist geist_wasm.cpp)
target_compile_options(geist PRIVATE ${EH})
target_link_libraries(geist PRIVATE geist_static)
set_target_properties(geist PROPERTIES SUFFIX ".mjs")
target_link_options(geist PRIVATE
  ${PORTS} ${EH}
  -lembind -lworkerfs.js -lnodefs.js
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createGeist
  -sENVIRONMENT=web,worker,node
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=64MB -sSTACK_SIZE=4MB
  -sFORCE_FILESYSTEM=1 -sEXPORTED_RUNTIME_METHODS=FS,NODEFS,WORKERFS,HEAPU8)

# Drop the module into the SPA so app/ deploys on its own.
set(APP_GEIST_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../app/geist")
add_custom_command(TARGET geist POST_BUILD
  COMMAND ${CMAKE_COMMAND} -E make_directory "${APP_GEIST_DIR}"
  COMMAND ${CMAKE_COMMAND} -E copy_if_different
          "$<TARGET_FILE_DIR:geist>/geist.mjs" "$<TARGET_FILE_DIR:geist>/geist.wasm"
          "${APP_GEIST_DIR}/"
  COMMENT "Copying geist.mjs/geist.wasm into app/geist/")
