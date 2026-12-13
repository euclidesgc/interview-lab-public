# whisper.cpp -> WebAssembly with the Interview Lab binding (binding.cpp). Driven by build.sh.
cmake_minimum_required(VERSION 3.14)
project(interview_lab_whisper_wasm C CXX)

# whisper.cpp source dir (clone at the commit in version.json, patched by build.sh).
set(WHISPER_DIR "" CACHE PATH "whisper.cpp source dir")
# ON = pthreads build (mt), OFF = single thread (st).
option(WW_PTHREADS "build with pthreads" ON)
set(WW_POOL_SIZE 8 CACHE STRING "PTHREAD_POOL_SIZE (mt)")
set(WW_ENVIRONMENT "web,worker" CACHE STRING "emscripten ENVIRONMENT")
set(WW_VERSION "dev" CACHE STRING "version string compiled into ww_version()")

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_subdirectory(${WHISPER_DIR} whisper.cpp EXCLUDE_FROM_ALL)

add_executable(whisper-wasm ${CMAKE_CURRENT_SOURCE_DIR}/binding.cpp)
target_link_libraries(whisper-wasm PRIVATE whisper)
target_compile_definitions(whisper-wasm PRIVATE WW_VERSION="${WW_VERSION}")
set_target_properties(whisper-wasm PROPERTIES OUTPUT_NAME whisper-wasm SUFFIX ".mjs")

# No embind and DYNAMIC_EXECUTION=0: the generated JS has no eval/new Function (CSP).
set(WW_LINK
    -O3
    -msimd128
    -sMODULARIZE=1
    -sEXPORT_ES6=1
    -sEXPORT_NAME=createWhisperModule
    -sENVIRONMENT=${WW_ENVIRONMENT}
    -sDYNAMIC_EXECUTION=0
    -sALLOW_MEMORY_GROWTH=1
    -sINITIAL_MEMORY=256MB
    -sMAXIMUM_MEMORY=2GB
    -sSTACK_SIZE=5MB
    -sFORCE_FILESYSTEM=1
    -sFILESYSTEM=1
    -sEXIT_RUNTIME=0
    -sEXPORTED_FUNCTIONS=_malloc,_free,_ww_version,_ww_max_threads,_ww_system_info,_ww_init,_ww_init_from_buffer,_ww_free,_ww_transcribe
    -sEXPORTED_RUNTIME_METHODS=cwrap,ccall,FS,HEAPF32,HEAPU8,UTF8ToString,stringToNewUTF8
)

if (WW_PTHREADS)
    target_compile_options(whisper-wasm PRIVATE -pthread)
    target_compile_definitions(whisper-wasm PRIVATE WW_MAX_THREADS=${WW_POOL_SIZE})
    list(APPEND WW_LINK
        -pthread
        -sPTHREAD_POOL_SIZE=${WW_POOL_SIZE}
        -sDEFAULT_PTHREAD_STACK_SIZE=2MB
    )
endif()

target_link_options(whisper-wasm PRIVATE ${WW_LINK})
