/* Fixed, descriptor-only still renderer. It is never an unsandboxed fallback. */
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include <libavcodec/avcodec.h>
#include <libavutil/error.h>
#include <libavutil/frame.h>
#include <libavutil/log.h>
#include <libavutil/mem.h>
#include <libavutil/opt.h>
#include <libavutil/pixfmt.h>
#include <libswscale/swscale.h>

#define MAX_INPUT_BYTES (64 * 1024 * 1024)
#define MAX_INPUT_PIXELS 40000000
#define MAX_INPUT_DIMENSION 65535
#define MAX_SINGLE_ALLOCATION (128 * 1024 * 1024)

static int reject(void) { return 71; }

static int parse_positive(const char *text, int64_t maximum, int64_t *value) {
    char *end = NULL;
    errno = 0;
    if (!text || !*text || *text < '1' || *text > '9') return -1;
    long long result = strtoll(text, &end, 10);
    if (errno != 0 || !end || *end || result < 1 || result > maximum) return -1;
    *value = (int64_t)result;
    return 0;
}

static int write_all(const uint8_t *data, size_t size) {
    while (size > 0) {
        ssize_t n = write(STDOUT_FILENO, data, size);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return -1;
        data += n;
        size -= (size_t)n;
    }
    return 0;
}

static int preset(const char *name, int64_t *edge, int64_t *max_output) {
    if (strcmp(name, "thumb_320") == 0) {
        *edge = 320;
        *max_output = 1 << 20;
    } else if (strcmp(name, "thumb_720") == 0) {
        *edge = 720;
        *max_output = 4 << 20;
    } else if (strcmp(name, "display_1920") == 0) {
        *edge = 1920;
        *max_output = 8 << 20;
    } else {
        return -1;
    }
    return 0;
}

static int read_input(AVPacket *packet, enum AVCodecID *codec) {
    struct stat st;
    static const uint8_t png_magic[8] = {137, 80, 78, 71, 13, 10, 26, 10};
    if (fstat(3, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size < 8 || st.st_size > MAX_INPUT_BYTES)
        return -1;
    if (av_new_packet(packet, (int)st.st_size) < 0) return -1;
    size_t total = 0;
    while (total < (size_t)st.st_size) {
        ssize_t n = pread(3, packet->data + total, (size_t)st.st_size - total, (off_t)total);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return -1;
        total += (size_t)n;
    }
    if (memcmp(packet->data, png_magic, sizeof(png_magic)) == 0) {
        *codec = AV_CODEC_ID_PNG;
    } else if (packet->data[0] == 0xff && packet->data[1] == 0xd8) {
        *codec = AV_CODEC_ID_MJPEG;
    } else {
        return -1;
    }
    return 0;
}

/* An additional frame would be an animation, not an allowed still image. */
static int exactly_one_frame(AVCodecContext *decoder) {
    AVFrame *extra = av_frame_alloc();
    if (!extra) return -1;
    int result = avcodec_receive_frame(decoder, extra);
    if (result == AVERROR(EAGAIN)) {
        if (avcodec_send_packet(decoder, NULL) < 0) {
            av_frame_free(&extra);
            return -1;
        }
        result = avcodec_receive_frame(decoder, extra);
    }
    av_frame_free(&extra);
    return result == AVERROR_EOF ? 0 : -1;
}

static void orient_bgra(const AVFrame *source, AVFrame *destination, int orientation) {
    const int width = source->width;
    const int height = source->height;
    for (int y = 0; y < destination->height; y++) {
        for (int x = 0; x < destination->width; x++) {
            int sx = x, sy = y;
            switch (orientation) {
            case 2: sx = width - 1 - x; break;
            case 3: sx = width - 1 - x; sy = height - 1 - y; break;
            case 4: sy = height - 1 - y; break;
            case 5: sx = y; sy = x; break;
            case 6: sx = y; sy = height - 1 - x; break;
            case 7: sx = width - 1 - y; sy = height - 1 - x; break;
            case 8: sx = width - 1 - y; sy = x; break;
            default: break;
            }
            memcpy(destination->data[0] + y * destination->linesize[0] + x * 4,
                   source->data[0] + sy * source->linesize[0] + sx * 4, 4);
        }
    }
}

int main(int argc, char **argv) {
    int64_t width, height, orientation, edge, max_output;
    if (argc != 5 || parse_positive(argv[1], MAX_INPUT_DIMENSION, &width) != 0 ||
        parse_positive(argv[2], MAX_INPUT_DIMENSION, &height) != 0 ||
        parse_positive(argv[3], 8, &orientation) != 0 ||
        width > MAX_INPUT_PIXELS / height || preset(argv[4], &edge, &max_output) != 0)
        return reject();
    av_log_set_level(AV_LOG_QUIET);
    av_max_alloc(MAX_SINGLE_ALLOCATION);
    AVPacket *input = av_packet_alloc();
    enum AVCodecID codec_id = AV_CODEC_ID_NONE;
    if (!input || read_input(input, &codec_id) != 0) return reject();
    const AVCodec *codec = avcodec_find_decoder(codec_id);
    AVCodecContext *decoder = codec ? avcodec_alloc_context3(codec) : NULL;
    AVFrame *decoded = av_frame_alloc();
    if (!decoder || !decoded) return reject();
    decoder->thread_count = 1;
    decoder->thread_type = 0;
    decoder->max_pixels = MAX_INPUT_PIXELS;
    decoder->err_recognition = AV_EF_EXPLODE | AV_EF_CRCCHECK;
    if (avcodec_open2(decoder, codec, NULL) < 0 || avcodec_send_packet(decoder, input) < 0)
        return reject();
    int result = avcodec_receive_frame(decoder, decoded);
    if (result == AVERROR(EAGAIN)) {
        if (avcodec_send_packet(decoder, NULL) < 0) return reject();
        result = avcodec_receive_frame(decoder, decoded);
    }
    if (result < 0 || decoded->decode_error_flags || decoded->width != width || decoded->height != height ||
        exactly_one_frame(decoder) != 0)
        return reject();

    int64_t out_width = orientation >= 5 ? height : width;
    int64_t out_height = orientation >= 5 ? width : height;
    int64_t longest = out_width > out_height ? out_width : out_height;
    if (longest > edge) {
        out_width = (out_width * edge + longest / 2) / longest;
        out_height = (out_height * edge + longest / 2) / longest;
        if (out_width < 1) out_width = 1;
        if (out_height < 1) out_height = 1;
    }
    int pre_width = (int)(orientation >= 5 ? out_height : out_width);
    int pre_height = (int)(orientation >= 5 ? out_width : out_height);
    AVFrame *scaled = av_frame_alloc();
    AVFrame *oriented = av_frame_alloc();
    if (!scaled || !oriented) return reject();
    scaled->format = AV_PIX_FMT_BGRA;
    scaled->width = pre_width;
    scaled->height = pre_height;
    oriented->format = AV_PIX_FMT_BGRA;
    oriented->width = (int)out_width;
    oriented->height = (int)out_height;
    if (av_frame_get_buffer(scaled, 32) < 0 || av_frame_get_buffer(oriented, 32) < 0) return reject();
    struct SwsContext *scaler = sws_getContext(decoded->width, decoded->height, decoded->format,
                                              pre_width, pre_height, AV_PIX_FMT_BGRA,
                                              SWS_BILINEAR, NULL, NULL, NULL);
    if (!scaler || sws_scale(scaler, (const uint8_t * const *)decoded->data, decoded->linesize,
                             0, decoded->height, scaled->data, scaled->linesize) != pre_height)
        return reject();
    orient_bgra(scaled, oriented, (int)orientation);

    const AVCodec *webp = avcodec_find_encoder_by_name("libwebp");
    AVCodecContext *encoder = webp ? avcodec_alloc_context3(webp) : NULL;
    AVPacket *output = av_packet_alloc();
    if (!encoder || !output) return reject();
    encoder->width = (int)out_width;
    encoder->height = (int)out_height;
    encoder->pix_fmt = AV_PIX_FMT_BGRA;
    encoder->time_base = (AVRational){1, 1};
    encoder->thread_count = 1;
    encoder->thread_type = 0;
    if (av_opt_set_int(encoder->priv_data, "lossless", 1, 0) < 0 ||
        avcodec_open2(encoder, webp, NULL) < 0)
        return reject();
    oriented->pts = 0;
    if (avcodec_send_frame(encoder, oriented) < 0) return reject();
    result = avcodec_receive_packet(encoder, output);
    if (result == AVERROR(EAGAIN)) {
        if (avcodec_send_frame(encoder, NULL) < 0) return reject();
        result = avcodec_receive_packet(encoder, output);
    }
    if (result < 0 || output->size < 12 || output->size > max_output ||
        memcmp(output->data, "RIFF", 4) != 0 || memcmp(output->data + 8, "WEBP", 4) != 0 ||
        write_all(output->data, (size_t)output->size) != 0)
        return reject();
    av_packet_free(&output);
    avcodec_free_context(&encoder);
    sws_freeContext(scaler);
    av_frame_free(&oriented);
    av_frame_free(&scaled);
    av_frame_free(&decoded);
    avcodec_free_context(&decoder);
    av_packet_free(&input);
    return 0;
}
