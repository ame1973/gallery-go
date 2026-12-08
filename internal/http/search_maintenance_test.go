package httpapi

import (
	"net/http/httptest"
	"strings"
	"testing"

	"gallerygo/internal/jobs"
	"gallerygo/internal/search"
	"gallerygo/internal/store"
)

func TestMediaMaintenanceResumeHTTPRequiresAuthorityAndPreservesHistory(t *testing.T) {
	db, h := authFixture(t)
	admin, _ := ownerClient(t, h)
	viewerUser := createHTTPUser(t, admin, "maintenance-viewer", "user")
	viewer := accountClient(t, h, viewerUser.Username, testPassword)
	queue, err := jobs.New(db, jobs.DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	maintenance := search.NewMediaMaintenance(db, queue, nil)
	if created, err := maintenance.Schedule(t.Context()); err != nil || !created {
		t.Fatal("schedule initial backfill", created, err)
	}
	lease, err := queue.Claim(t.Context(), "fixture-worker", []string{search.MediaMaintenanceKind})
	if err != nil {
		t.Fatal(err)
	}
	if err := queue.Fail(t.Context(), lease, "PROCESSING_FAILED", false); err != nil {
		t.Fatal(err)
	}
	// This fixture models the existing per-job attempt ceiling; history is retained.
	if _, err := db.Exec(`UPDATE jobs SET attempts=100,max_attempts=100 WHERE id=?`, lease.Job.ID); err != nil {
		t.Fatal(err)
	}
	old, err := queue.Get(t.Context(), lease.Job.ID)
	if err != nil {
		t.Fatal(err)
	}
	path := "/api/v2/admin/jobs/" + old.ID + "/resume-media-index"
	tag := resourceETag("job", old.ID, old.Version)
	key := store.NewID()
	for _, tc := range []struct {
		client adminClient
		status int
		code   string
	}{
		{adminClient{handler: h}, 401, "UNAUTHENTICATED"},
		{viewer, 403, "ADMIN_REQUIRED"},
	} {
		expectCode(t, tc.client.request("POST", path, nil, tag, store.NewID()), tc.status, tc.code)
	}
	expectCode(t, admin.request("POST", path, nil, "", store.NewID()), 428, "PRECONDITION_REQUIRED")
	expectCode(t, admin.request("POST", path, nil, resourceETag("job", old.ID, old.Version+1), store.NewID()), 409, "VERSION_CONFLICT")
	expectCode(t, admin.request("POST", path, nil, tag, ""), 422, "VALIDATION_FAILED")
	expectCode(t, admin.request("POST", path, map[string]any{"job": "override"}, tag, store.NewID()), 400, "INVALID_BODY")
	expectCode(t, admin.request("POST", path+"?force=true", nil, tag, store.NewID()), 400, "INVALID_FILTER")
	r := httptest.NewRequest("POST", path, nil)
	r.AddCookie(admin.cookie)
	r.Header.Set("Origin", testOrigin)
	r.Header.Set("X-CSRF-Token", "wrong")
	r.Header.Set("If-Match", tag)
	r.Header.Set("Idempotency-Key", store.NewID())
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	expectCode(t, w, 403, "CSRF_REJECTED")
	if _, err := db.Exec(`CREATE TRIGGER fixture_fail_resume_audit BEFORE INSERT ON audit_events WHEN NEW.event_type='search_media_maintenance_resumed' BEGIN SELECT RAISE(ABORT,'private fixture diagnostic'); END`); err != nil {
		t.Fatal(err)
	}
	failed := admin.request("POST", path, nil, tag, key)
	expectCode(t, failed, 500, "INTERNAL_ERROR")
	if strings.Contains(failed.Body.String(), "private fixture diagnostic") {
		t.Fatal("private SQL diagnostic leaked")
	}
	var pointer string
	var jobCount int
	if err := db.QueryRow(`SELECT job_id,(SELECT COUNT(*) FROM jobs WHERE kind=?) FROM search_media_maintenance WHERE id=1`, search.MediaMaintenanceKind).Scan(&pointer, &jobCount); err != nil || pointer != old.ID || jobCount != 1 {
		t.Fatal("failed resume changed the pointer or created a job", pointer, jobCount, err)
	}
	if _, err := db.Exec(`DROP TRIGGER fixture_fail_resume_audit`); err != nil {
		t.Fatal(err)
	}
	response := admin.request("POST", path, nil, tag, key)
	newJob := responseJob(t, response, 202)
	if newJob.ID == old.ID || newJob.Status != "queued" || response.Header().Get("Location") != "/api/v2/admin/jobs/"+newJob.ID {
		t.Fatal("resume did not create a fresh job", newJob, response.Header())
	}
	replayed := responseJob(t, admin.request("POST", path, nil, tag, key), 202)
	if replayed.ID != newJob.ID || replayed.Version != newJob.Version {
		t.Fatal("idempotent replay created different work", replayed)
	}
	expectCode(t, admin.request("POST", path, nil, tag, store.NewID()), 409, "JOB_STATE_CONFLICT")
	expectCode(t, admin.request("POST", "/api/v2/admin/jobs/"+newJob.ID+"/resume-media-index", nil, resourceETag("job", newJob.ID, newJob.Version), key), 409, "IDEMPOTENCY_CONFLICT")
	var preserved, resumedAudit, attempts int
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM jobs WHERE id=? AND status='failed' AND attempts=100),(SELECT COUNT(*) FROM audit_events WHERE event_type='search_media_maintenance_resumed'),(SELECT COUNT(*) FROM job_attempts WHERE job_id=?)`, old.ID, old.ID).Scan(&preserved, &resumedAudit, &attempts); err != nil || preserved != 1 || resumedAudit != 1 || attempts != 1 {
		t.Fatal("resume erased history or duplicated audit", preserved, resumedAudit, attempts, err)
	}
	newPath := "/api/v2/admin/jobs/" + newJob.ID
	coalesced := responseJob(t, admin.request("POST", newPath+"/resume-media-index", nil, resourceETag("job", newJob.ID, newJob.Version), store.NewID()), 202)
	if coalesced.ID != newJob.ID {
		t.Fatal("active maintenance was not coalesced", coalesced)
	}
	cancelled := responseJob(t, admin.request("POST", newPath+"/cancel", nil, resourceETag("job", newJob.ID, newJob.Version), store.NewID()), 200)
	retried := responseJob(t, admin.request("POST", newPath+"/retry", nil, resourceETag("job", newJob.ID, cancelled.Version), store.NewID()), 202)
	if retried.ID != newJob.ID || retried.Status != "queued" {
		t.Fatal("standard retry did not preserve the job", retried)
	}
	next, err := queue.Claim(t.Context(), "resume-http-worker", []string{search.MediaMaintenanceKind})
	if err != nil || next.Job.ID != newJob.ID {
		t.Fatal("retried maintenance could not be claimed", next, err)
	}
	if err := maintenance.Process(t.Context(), next); err != nil {
		t.Fatal("retried maintenance did not complete", err)
	}
	completed := responseJob(t, admin.request("GET", newPath, nil, "", ""), 200)
	if completed.Status != "succeeded" {
		t.Fatal(completed)
	}
	expectCode(t, admin.request("POST", newPath+"/resume-media-index", nil, resourceETag("job", completed.ID, completed.Version), store.NewID()), 409, "JOB_STATE_CONFLICT")
}
