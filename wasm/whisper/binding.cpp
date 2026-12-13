// whisper.cpp binding for the browser (Interview Lab).
//
// Plain C exports (no embind), so the generated JS needs no `new Function`/eval and runs under the
// app's CSP (`script-src 'self' 'wasm-unsafe-eval'`). Meant to be called with ccall/cwrap inside a
// Web Worker: whisper_full runs synchronously on the calling thread (ggml spawns its own pthreads
// in the `mt` variant).
//
// Decoding mirrors whisper-server (same whisper.cpp commit) /inference as the server calls it today
// (src/core/voice/whisper.ts):
//   flags: --language auto --threads N --suppress-nst --no-language-probabilities [--audio-ctx N]
//   form:  response_format=verbose_json, language (auto | en | pt ...), prompt
// The result carries what src/core/voice/sttLanguage.ts needs: the language used/detected and, per
// segment, start/end in seconds and avg_logprob computed exactly like the server's verbose_json.
//
// Exports (see README.md for the JS side):
//   const char *       ww_version(void)
//   int                ww_max_threads(void)
//   const char *       ww_system_info(void)
//   whisper_context *  ww_init(const char * model_path)                  // MEMFS path; 0 on failure
//   whisper_context *  ww_init_from_buffer(const void * data, int size)  // caller may free data after
//   void               ww_free(whisper_context * ctx)
//   const char *       ww_transcribe(ctx, const float * pcm, int n_samples, const char * language,
//                                    const char * prompt, int n_threads, int audio_ctx)
// ww_transcribe returns JSON (valid until the next ww_transcribe call), never NULL.

#include "whisper.h"

#include <emscripten/emscripten.h>

#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <string>

#ifndef WW_VERSION
#define WW_VERSION "dev"
#endif

namespace {

std::string g_result;  // last JSON result

void json_str(std::string & out, const char * s) {
    out += '"';
    for (const unsigned char * p = (const unsigned char *) (s ? s : ""); *p; ++p) {
        const unsigned char c = *p;
        switch (c) {
            case '"':  out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n";  break;
            case '\r': out += "\\r";  break;
            case '\t': out += "\\t";  break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else {
                    out += (char) c;  // UTF-8 bytes pass through (whisper may cut a code point; JS decodes leniently)
                }
        }
    }
    out += '"';
}

// JSON number, or null when not finite (a segment without tokens gives 0/0).
void json_num(std::string & out, double v, const char * fmt = "%.6g") {
    if (!std::isfinite(v)) {
        out += "null";
        return;
    }
    char buf[32];
    snprintf(buf, sizeof(buf), fmt, v);
    out += buf;
}

const char * error_json(const char * message) {
    g_result = "{\"error\":";
    json_str(g_result, message);
    g_result += "}";
    return g_result.c_str();
}

int max_threads() {
#ifdef __EMSCRIPTEN_PTHREADS__
#ifndef WW_MAX_THREADS
#define WW_MAX_THREADS 8
#endif
    return WW_MAX_THREADS;  // == PTHREAD_POOL_SIZE: never ask for more threads than prespawned workers
#else
    return 1;
#endif
}

whisper_context_params context_params() {
    whisper_context_params cparams = whisper_context_default_params();
    // whisper-server defaults (use_gpu=true, flash_attn=true); there is no GPU backend in wasm.
    cparams.use_gpu    = true;
    cparams.flash_attn = true;
    return cparams;
}

}  // namespace

extern "C" {

EMSCRIPTEN_KEEPALIVE
const char * ww_version(void) {
    return WW_VERSION;
}

EMSCRIPTEN_KEEPALIVE
int ww_max_threads(void) {
    return max_threads();
}

EMSCRIPTEN_KEEPALIVE
const char * ww_system_info(void) {
    return whisper_print_system_info();
}

EMSCRIPTEN_KEEPALIVE
whisper_context * ww_init(const char * model_path) {
    return whisper_init_from_file_with_params(model_path, context_params());
}

EMSCRIPTEN_KEEPALIVE
whisper_context * ww_init_from_buffer(const void * data, int size) {
    if (!data || size <= 0) return nullptr;
    return whisper_init_from_buffer_with_params(const_cast<void *>(data), (size_t) size, context_params());
}

EMSCRIPTEN_KEEPALIVE
void ww_free(whisper_context * ctx) {
    if (ctx) whisper_free(ctx);
}

// Transcribes `n` float samples (16 kHz mono) at `pcm`.
//   language: "auto" (or "" / NULL) = detect; otherwise an ISO 639-1 code ("en", "pt", ...) forced
//             for this call. Unknown codes return {"error":...}.
//   prompt:   initial prompt for this call ("" / NULL = none).
//   n_threads: clamped to [1, ww_max_threads()].
//   audio_ctx: encoder context (0 = full 30 s window; the app uses 768).
// Result: {"version","text","language","language_full","detected","duration","ms","threads",
//          "audio_ctx","segments":[{"text","start","end","avg_logprob","no_speech_prob"}],
//          "timings":{...}}   or {"error": "..."}.
EMSCRIPTEN_KEEPALIVE
const char * ww_transcribe(whisper_context * ctx, const float * pcm, int n, const char * language,
                           const char * prompt, int n_threads, int audio_ctx) {
    g_result.clear();
    if (!ctx) return error_json("no context");
    if (!pcm || n <= 0) return error_json("no audio");

    if (n_threads < 1) n_threads = 1;
    if (n_threads > max_threads()) n_threads = max_threads();

    std::string lang = (language && *language) ? language : "auto";
    if (lang != "auto" && whisper_lang_id(lang.c_str()) < 0) return error_json("unknown language");
    // Same as the server: an English-only model always decodes as English.
    if (!whisper_is_multilingual(ctx)) lang = "en";
    const bool detect = lang == "auto";

    // --- mirror of server.cpp /inference -------------------------------------------------------
    // whisper_params defaults: best_of=2, beam_size=-1 (greedy), temperature=0, temperature_inc=0.2,
    // entropy_thold=2.4, logprob_thold=-1, no_speech_thold=0.6, word_thold=0.01, no_context=true,
    // max_len=0 -> 60, no_timestamps=false, detect_language=false, carry_initial_prompt=false.
    // response_format=verbose_json => token_timestamps=true (with max_len=60 the segments wrap at
    // ~60 chars; segment boundaries weigh avg_logprob in transcriptScore, so keep them identical).
    whisper_full_params wp = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
    wp.strategy         = WHISPER_SAMPLING_GREEDY;
    wp.print_realtime   = false;
    wp.print_progress   = false;
    wp.print_timestamps = false;  // stdout printing only
    wp.print_special    = false;
    wp.translate        = false;
    wp.language         = lang.c_str();
    wp.detect_language  = false;
    wp.n_threads        = n_threads;
    wp.offset_ms        = 0;
    wp.duration_ms      = 0;
    wp.thold_pt         = 0.01f;
    wp.max_len          = 60;
    wp.split_on_word    = false;
    wp.audio_ctx        = audio_ctx > 0 ? audio_ctx : 0;
    wp.debug_mode       = false;
    wp.tdrz_enable      = false;
    wp.initial_prompt   = prompt ? prompt : "";
    wp.carry_initial_prompt = false;
    wp.greedy.best_of        = 2;
    wp.beam_search.beam_size = -1;
    wp.temperature      = 0.0f;
    wp.no_speech_thold  = 0.6f;
    wp.temperature_inc  = 0.2f;
    wp.entropy_thold    = 2.4f;
    wp.logprob_thold    = -1.0f;
    wp.no_timestamps    = false;
    wp.token_timestamps = true;
    wp.no_context       = true;
    wp.suppress_nst     = true;   // --suppress-nst
    wp.vad              = false;

    whisper_reset_timings(ctx);
    const auto t0 = std::chrono::steady_clock::now();
    // The server calls whisper_full_parallel(..., n_processors=1), which is whisper_full.
    const int rc = whisper_full(ctx, wp, pcm, n);
    const double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
    if (rc != 0) return error_json("failed to process audio");

    const int lang_id = whisper_full_lang_id(ctx);
    const char * code = whisper_lang_str(lang_id);
    const char * full = whisper_lang_str_full(lang_id);
    const whisper_token eot = whisper_token_eot(ctx);

    std::string text;
    std::string segs = "[";
    const int n_seg = whisper_full_n_segments(ctx);
    for (int i = 0; i < n_seg; ++i) {
        const char * seg_text = whisper_full_get_segment_text(ctx, i);
        text += seg_text;
        text += "\n";  // output_str(): one line per segment

        // verbose_json avg_logprob: sum of plog over the non-special tokens (id < eot), divided by
        // ALL tokens of the segment (special ones included), exactly as server.cpp does.
        float total_logprob = 0;
        const int n_tok = whisper_full_n_tokens(ctx, i);
        for (int j = 0; j < n_tok; ++j) {
            const whisper_token_data td = whisper_full_get_token_data(ctx, i, j);
            if (td.id >= eot) continue;
            total_logprob += td.plog;
        }
        const float avg_logprob = total_logprob / n_tok;

        if (i) segs += ",";
        segs += "{\"text\":";
        json_str(segs, seg_text);
        segs += ",\"start\":";
        json_num(segs, whisper_full_get_segment_t0(ctx, i) * 0.01, "%.2f");
        segs += ",\"end\":";
        json_num(segs, whisper_full_get_segment_t1(ctx, i) * 0.01, "%.2f");
        segs += ",\"avg_logprob\":";
        json_num(segs, avg_logprob);
        segs += ",\"no_speech_prob\":";
        json_num(segs, whisper_full_get_segment_no_speech_prob(ctx, i));
        segs += "}";
    }
    segs += "]";

    g_result = "{\"version\":";
    json_str(g_result, WW_VERSION);
    g_result += ",\"text\":";
    json_str(g_result, text.c_str());
    // language: the language decoded in (detected when "auto", the forced one otherwise).
    g_result += ",\"language\":";
    json_str(g_result, code ? code : "unknown");
    g_result += ",\"language_full\":";
    json_str(g_result, full ? full : "unknown");
    g_result += detect ? ",\"detected\":true" : ",\"detected\":false";
    g_result += ",\"duration\":";
    json_num(g_result, (double) n / WHISPER_SAMPLE_RATE, "%.3f");
    g_result += ",\"ms\":";
    json_num(g_result, ms, "%.1f");
    g_result += ",\"threads\":" + std::to_string(n_threads);
    g_result += ",\"audio_ctx\":" + std::to_string(wp.audio_ctx);
    g_result += ",\"segments\":" + segs;

    // whisper_get_timings returns per-call AVERAGES (t_x_us / n_x), heap-allocated with `new`.
    if (whisper_timings * tm = whisper_get_timings(ctx)) {
        g_result += ",\"timings\":{\"sample_ms\":";
        json_num(g_result, tm->sample_ms, "%.2f");
        g_result += ",\"encode_ms\":";
        json_num(g_result, tm->encode_ms, "%.2f");
        g_result += ",\"decode_ms\":";
        json_num(g_result, tm->decode_ms, "%.2f");
        g_result += ",\"batchd_ms\":";
        json_num(g_result, tm->batchd_ms, "%.2f");
        g_result += ",\"prompt_ms\":";
        json_num(g_result, tm->prompt_ms, "%.2f");
        g_result += "}";
        delete tm;
    }
    g_result += "}";
    return g_result.c_str();
}

}  // extern "C"
