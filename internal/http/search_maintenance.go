package httpapi

import (
	"net/http"

	"gallerygo/internal/search"
)

type searchMaintenanceHandler struct{ service *search.MediaMaintenance }

func (h searchMaintenanceHandler) resume(w http.ResponseWriter, r *http.Request) {
	if r.URL.RawQuery != "" {
		problem(w, 400, "INVALID_FILTER", "Index maintenance does not accept query parameters.")
		return
	}
	version, ok := resourcePrecondition(w, r, "job", r.PathValue("job_id"))
	if !ok {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok || !requireEmptyBody(w, r) {
		return
	}
	job, err := h.service.Resume(r.Context(), currentSession(r), r.PathValue("job_id"), version, key)
	if err != nil {
		requestError(w, err)
		return
	}
	w.Header().Set("Location", "/api/v2/admin/jobs/"+job.ID)
	w.Header().Set("ETag", resourceETag("job", job.ID, job.Version))
	writeJSON(w, http.StatusAccepted, job)
}
