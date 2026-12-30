package httpapi

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"gallerygo/internal/media"
)

type mediaHandler struct{ service *media.Service }

func (h mediaHandler) search(w http.ResponseWriter, r *http.Request) {
	page, ok := readPage(w, r)
	if !ok {
		return
	}
	if page.cursor.Position != "" || (page.query.Has("cursor") && page.query.Get("cursor") == "") {
		problem(w, 400, "INVALID_CURSOR", "Use a valid media search continuation.")
		return
	}
	for key, values := range page.query {
		if key == "limit" || key == "cursor" {
			continue
		}
		if (key != "filename_contains" && key != "kind" && key != "source_id") || len(values) != 1 || values[0] == "" {
			problem(w, 400, "INVALID_FILTER", "Use one filename_contains and optionally one source_id, kind (image or video), limit and cursor.")
			return
		}
	}
	filter := media.FilenameFilter{
		Text: page.query.Get("filename_contains"), Kind: page.query.Get("kind"), SourceID: page.query.Get("source_id"),
	}
	if filter.Text == "" {
		problem(w, 400, "INVALID_FILTER", "Supply one nonempty filename_contains literal.")
		return
	}
	items, err := h.service.SearchFilenames(r.Context(), currentSession(r), filter, page.cursor.After, page.limit+1)
	if err != nil {
		requestError(w, err)
		return
	}
	writePage(w, page, items, func(item media.Metadata) string { return item.ID })
}

func (h mediaHandler) get(w http.ResponseWriter, r *http.Request) {
	item, err := h.service.Get(r.Context(), currentSession(r), r.PathValue("media_id"))
	if err != nil {
		requestError(w, err)
		return
	}
	writeJSON(w, 200, item)
}

func (h mediaHandler) variants(w http.ResponseWriter, r *http.Request) {
	page, ok := readPage(w, r)
	if !ok {
		return
	}
	items, err := h.service.Variants(r.Context(), currentSession(r), r.PathValue("media_id"), page.cursor.After, page.limit+1)
	if err != nil {
		requestError(w, err)
		return
	}
	writePage(w, page, items, func(item media.Variant) string { return item.ID })
}

func (h mediaHandler) variantContent(w http.ResponseWriter, r *http.Request) {
	expected, ok := variantReadExpectation(w, r)
	if !ok {
		return
	}
	var content *media.Content
	var err error
	if expected == nil {
		content, err = h.service.OpenVariant(r.Context(), currentSession(r), r.PathValue("media_id"), r.PathValue("variant_id"))
	} else {
		content, err = h.service.OpenVariantForContext(r.Context(), currentSession(r), r.PathValue("media_id"), r.PathValue("variant_id"), *expected)
	}
	if err != nil {
		requestError(w, err)
		return
	}
	defer content.Close()
	serveMedia(w, r, content)
}

// A complete optional expectation narrows the existing authorized read. Partial,
// duplicate or malformed values fail before any content or validator is returned.
func variantReadExpectation(w http.ResponseWriter, r *http.Request) (*media.VariantReadExpectation, bool) {
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		problem(w, 400, "INVALID_FILTER", "Use a complete valid preview identity and revision, if provided.")
		return nil, false
	}
	names := []string{"expected_user_id", "expected_scope_id", "expected_revision_id"}
	present := 0
	for _, name := range names {
		values, exists := query[name]
		if !exists {
			continue
		}
		present++
		if len(values) != 1 || values[0] == "" || len(values[0]) > 128 || !utf8.ValidString(values[0]) || strings.ContainsFunc(values[0], unicode.IsControl) {
			problem(w, 400, "INVALID_FILTER", "Use a complete valid preview identity and revision, if provided.")
			return nil, false
		}
	}
	if present == 0 {
		return nil, true
	}
	if present != len(names) {
		problem(w, 400, "INVALID_FILTER", "Use a complete valid preview identity and revision, if provided.")
		return nil, false
	}
	return &media.VariantReadExpectation{
		UserID: query[names[0]][0], ScopeID: query[names[1]][0], RevisionID: query[names[2]][0],
	}, true
}

func (h mediaHandler) original(w http.ResponseWriter, r *http.Request) {
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		problem(w, 400, "INVALID_FILTER", "Use valid expected user and revision IDs, if provided.")
		return
	}
	for _, name := range []string{"expected_user_id", "expected_revision_id"} {
		if values, present := query[name]; present && (len(values) != 1 || values[0] == "" || len(values[0]) > 128 || !utf8.ValidString(values[0]) || strings.ContainsFunc(values[0], unicode.IsControl)) {
			problem(w, 400, "INVALID_FILTER", "Use valid expected user and revision IDs, if provided.")
			return
		}
	}
	session := currentSession(r)
	if expected, present := query["expected_user_id"]; present && expected[0] != session.User.ID {
		// This comparison cannot grant access. OpenOriginal still rechecks the
		// session, account policy and resource visibility against the database.
		problem(w, 404, "NOT_FOUND", "The resource does not exist.")
		return
	}
	var content *media.Content
	if expected, present := query["expected_revision_id"]; present {
		content, err = h.service.OpenOriginalForRevision(r.Context(), session, r.PathValue("media_id"), expected[0])
	} else {
		content, err = h.service.OpenOriginal(r.Context(), session, r.PathValue("media_id"))
	}
	if err != nil {
		requestError(w, err)
		return
	}
	defer content.Close()
	serveMedia(w, r, content)
}

var singleRangePattern = regexp.MustCompile(`^bytes=([0-9]+-[0-9]*|-[0-9]+)$`)

// Keep native conditional ordering and numeric range handling. Invalid/multipart
// ranges become a native parse error only if If-Range/preconditions permit Range.
// A mismatched If-Range correctly returns the full representation instead of 416.
func contentRequest(r *http.Request) *http.Request {
	if r.Method == "HEAD" {
		copy := r.Clone(r.Context())
		copy.Header.Del("Range")
		return copy
	}
	value := strings.TrimSpace(r.Header.Get("Range"))
	if value == "" && len(r.Header.Values("Range")) == 0 {
		return r
	}
	suffixZero := strings.HasPrefix(value, "bytes=-") && strings.TrimLeft(strings.TrimPrefix(value, "bytes=-"), "0") == ""
	if len(r.Header.Values("Range")) != 1 || !singleRangePattern.MatchString(value) || suffixZero {
		copy := r.Clone(r.Context())
		copy.Header.Set("Range", "bytes=invalid")
		return copy
	}
	if value != r.Header.Get("Range") {
		copy := r.Clone(r.Context())
		copy.Header.Set("Range", value)
		return copy
	}
	return r
}

func serveMedia(w http.ResponseWriter, r *http.Request, content *media.Content) {
	w.Header().Set("Content-Type", content.MIME)
	w.Header().Set("ETag", content.ETag)
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("Vary", "Cookie")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox; frame-ancestors 'none'; base-uri 'none'")
	disposition := "inline"
	if content.Attachment {
		disposition = "attachment"
	}
	w.Header().Set("Content-Disposition", mime.FormatMediaType(disposition, map[string]string{"filename": content.Filename}))
	controller := http.NewResponseController(w)
	if err := controller.SetWriteDeadline(time.Now().Add(30 * time.Second)); err != nil && !errors.Is(err, http.ErrNotSupported) {
		requestError(w, err)
		return
	}
	defer controller.SetWriteDeadline(time.Time{})
	writer := &contentWriter{ResponseWriter: w, controller: controller, ctx: r.Context(), content: content}
	// ETag is the validator. Omitting Last-Modified avoids treating sub-second
	// source overwrites as a strong HTTP-date validator for a resumed download.
	http.ServeContent(writer, contentRequest(r), content.Filename, time.Time{}, content)
	if !writer.failed && (content.Err() != nil || writer.err != nil) {
		slog.Warn("media response interrupted", "request_id", w.Header().Get("X-Request-ID"), "read_error", content.Err(), "write_error", writer.err)
		// Headers may already be sent: never turn a partial body into a silent
		// success or append Problem JSON to media bytes. Reset/close the stream.
		panic(http.ErrAbortHandler)
	}
}

type contentWriter struct {
	http.ResponseWriter
	controller *http.ResponseController
	ctx        context.Context
	content    *media.Content
	failed     bool
	err        error
}

func (writer *contentWriter) WriteHeader(status int) {
	if status < 400 {
		writer.ResponseWriter.WriteHeader(status)
		return
	}
	writer.failed = true
	// ServeContent strips private headers on errors by default. Restore our
	// boundary without requiring a process-wide GODEBUG compatibility override.
	writer.Header().Del("Content-Length")
	writer.Header().Del("Content-Disposition")
	writer.Header().Set("Cache-Control", "private, no-store")
	writer.Header().Set("ETag", writer.content.ETag)
	code, detail := "CONTENT_UNAVAILABLE", "The media response could not be completed."
	if status == 416 {
		code, detail = "INVALID_RANGE", "Send one satisfiable bytes range. Multipart ranges are not supported."
		writer.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", writer.content.Size))
	} else if status == 412 {
		code, detail = "PRECONDITION_FAILED", "The content validator no longer matches."
	} else if status >= 500 {
		status = 503
	}
	problem(writer.ResponseWriter, status, code, detail)
}

func (writer *contentWriter) Write(data []byte) (int, error) {
	if writer.failed {
		return len(data), nil // Discard ServeContent's plain-text error body.
	}
	if err := writer.ctx.Err(); err != nil {
		writer.err = err
		return 0, err
	}
	if err := writer.controller.SetWriteDeadline(time.Now().Add(30 * time.Second)); err != nil && !errors.Is(err, http.ErrNotSupported) {
		writer.err = err
		return 0, err
	}
	n, err := writer.ResponseWriter.Write(data)
	if err == nil && n != len(data) {
		err = io.ErrShortWrite
	}
	if err != nil {
		writer.err = err
	}
	return n, err
}
