//go:build linux && (amd64 || arm64)

package main

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"gallerygo/internal/app"
	"gallerygo/internal/store"
)

func TestDoctorImageStorageIsPrivateReadOnlyAndExplicit(t *testing.T) {
	base := t.TempDir()
	source := filepath.Join(base, "disposable-source")
	for _, name := range []string{source, filepath.Join(source, ".gallerygo"), filepath.Join(source, ".gallerygo", "tmp"), filepath.Join(source, ".gallerygo", "variants")} {
		if err := os.Mkdir(name, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	marker := filepath.Join(source, ".private-marker")
	original := filepath.Join(source, "original.png")
	for _, item := range []struct {
		name    string
		content []byte
	}{{marker, []byte("marker")}, {original, []byte("original content")}} {
		if err := os.WriteFile(item.name, item.content, 0o400); err != nil {
			t.Fatal(err)
		}
	}
	config := filepath.Join(base, "config.yaml")
	contents, err := json.Marshal(map[string]any{"sources": []map[string]string{{"name": "test-source", "root": source, "marker": ".private-marker"}}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(config, contents, 0o600); err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	if err := run(t.Context(), []string{"migrate", "--config", config}, &output); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(original)
	if err != nil {
		t.Fatal(err)
	}
	output.Reset()
	if err := run(t.Context(), []string{"doctor", "--config", config, "--image-storage"}, &output); err != nil {
		t.Fatal(err)
	}
	var result struct {
		Database     string `json:"database"`
		Schema       string `json:"schema"`
		ImageStorage []struct {
			RootName string `json:"root_name"`
			State    string `json:"state"`
		} `json:"image_storage"`
	}
	if err := json.Unmarshal(output.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result.Database != "ok" || result.Schema != "ok" || len(result.ImageStorage) != 1 || result.ImageStorage[0].RootName != "test-source" || result.ImageStorage[0].State != "observed" {
		t.Fatal("unexpected layout report", result)
	}
	for _, secret := range []string{source, marker, ".private-marker"} {
		if strings.Contains(output.String(), secret) {
			t.Fatal("private filesystem detail leaked")
		}
	}
	after, err := os.Stat(original)
	if err != nil || !os.SameFile(before, after) || !before.ModTime().Equal(after.ModTime()) || before.Mode() != after.Mode() {
		t.Fatal("original metadata changed", err)
	}
	data, err := os.ReadFile(original)
	if err != nil || string(data) != "original content" {
		t.Fatal("original bytes changed", err)
	}
	for _, sub := range []string{"tmp", "variants"} {
		entries, err := os.ReadDir(filepath.Join(source, ".gallerygo", sub))
		if err != nil || len(entries) != 0 {
			t.Fatal("diagnostic created an artifact", entries, err)
		}
	}

	if err := os.Rename(filepath.Join(source, ".gallerygo", "tmp"), filepath.Join(source, ".gallerygo", "tmp-held")); err != nil {
		t.Fatal(err)
	}
	output.Reset()
	err = run(t.Context(), []string{"doctor", "--config", config, "--image-storage"}, &output)
	if err == nil || !strings.Contains(output.String(), `"state":"unavailable"`) || !strings.Contains(output.String(), `"reason":"IMAGE_LAYOUT_UNAVAILABLE"`) {
		t.Fatal("missing layout reported available", output.String(), err)
	}
	if strings.Contains(output.String()+err.Error(), source) || strings.Contains(output.String()+err.Error(), ".private-marker") {
		t.Fatal("failure exposed private filesystem data")
	}
	if _, err := os.Stat(filepath.Join(source, ".gallerygo", "tmp")); !os.IsNotExist(err) {
		t.Fatal("diagnostic recreated missing tmp", err)
	}

	output.Reset()
	if err := run(t.Context(), []string{"doctor", "--config", config}, &output); err != nil || strings.Contains(output.String(), "image_storage") || strings.Contains(output.String(), "legacy_image_review") {
		t.Fatal("default doctor changed", output.String(), err)
	}

	if err := os.Rename(filepath.Join(source, ".gallerygo", "tmp-held"), filepath.Join(source, ".gallerygo", "tmp")); err != nil {
		t.Fatal(err)
	}
	second := filepath.Join(base, "second-source")
	if err := os.Mkdir(second, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(second, ".marker"), []byte("marker"), 0o400); err != nil {
		t.Fatal(err)
	}
	contents, err = json.Marshal(map[string]any{"sources": []map[string]string{
		{"name": "test-source", "root": source, "marker": ".private-marker"},
		{"name": "unprepared", "root": second, "marker": ".marker"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(config, contents, 0o600); err != nil {
		t.Fatal(err)
	}
	output.Reset()
	err = run(t.Context(), []string{"doctor", "--config", config, "--image-storage"}, &output)
	if err == nil {
		t.Fatal("partially unavailable sources returned success")
	}
	if err := json.Unmarshal(output.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if len(result.ImageStorage) != 2 || result.ImageStorage[0].State != "observed" || result.ImageStorage[1].RootName != "unprepared" || result.ImageStorage[1].State != "unavailable" {
		t.Fatal("incomplete multi-source report", result)
	}
	if strings.Contains(output.String(), source) || strings.Contains(output.String(), second) {
		t.Fatal("multi-source report leaked a private path")
	}
	if _, err := os.Stat(filepath.Join(second, ".gallerygo")); !os.IsNotExist(err) {
		t.Fatal("diagnostic created a missing directory", err)
	}
	contents, err = json.Marshal(map[string]any{"sources": []map[string]string{{"name": "test-source", "root": source, "marker": "missing-private-marker"}}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(config, contents, 0o600); err != nil {
		t.Fatal(err)
	}
	output.Reset()
	err = run(t.Context(), []string{"doctor", "--config", config, "--image-storage"}, &output)
	if err == nil || !strings.Contains(output.String(), `"reason":"SOURCE_UNAVAILABLE"`) || strings.Contains(output.String(), "missing-private-marker") {
		t.Fatal("missing marker not safely classified", output.String(), err)
	}
}

func TestCompiledDoctorImageStorageCommand(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "source")
	for _, name := range []string{root, filepath.Join(root, ".gallerygo"), filepath.Join(root, ".gallerygo", "tmp"), filepath.Join(root, ".gallerygo", "variants")} {
		if err := os.Mkdir(name, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, ".marker"), []byte("mounted"), 0o400); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(base, "config.yaml")
	contents, err := json.Marshal(map[string]any{"sources": []map[string]string{{"name": "local-demo", "root": root, "marker": ".marker"}}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(config, contents, 0o600); err != nil {
		t.Fatal(err)
	}
	binary := filepath.Join(base, "gallerygo")
	if output, err := exec.CommandContext(t.Context(), "go", "build", "-o", binary, ".").CombinedOutput(); err != nil {
		t.Fatalf("build CLI: %v\n%s", err, output)
	}
	if output, err := exec.CommandContext(t.Context(), binary, "migrate", "--config", config).CombinedOutput(); err != nil {
		t.Fatalf("migrate disposable database: %v\n%s", err, output)
	}
	c, err := app.LoadConfig(config)
	if err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(t.Context(), c.Database)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	// Only metadata is needed. No historical cache file should be opened or created.
	if _, err := db.ExecContext(t.Context(), `
INSERT INTO libraries(id,name,created_at) VALUES('lib','private-library',0);
INSERT INTO albums(id,library_id,source_name,created_at,updated_at) VALUES('album','lib','private-album',0,0);
INSERT INTO media(id,album_id,kind,file_name,current_revision_id,created_at,updated_at)
 VALUES('item','album','image','private-photo.png','rev-current',0,0);
INSERT INTO media_revisions(id,media_id,source_sha256,source_size,source_mtime_ns,version,created_at)
 VALUES('rev-old','item','private-hash',1,0,1,0),('rev-current','item','private-hash',1,0,2,0);
INSERT INTO media_variants(id,revision_id,preset_key,preset_version,storage_path,mime,size_bytes,sha256,status,created_at,cache_review_required) VALUES
 ('v1','rev-current','thumb_320',1,'variants/private-a','image/webp',1,'private-hash','ready',0,1),
 ('v2','rev-current','display_1920',1,'variants/private-b','image/webp',1,'private-hash','retired',0,1),
 ('v3','rev-current','thumb_320',2,'variants/private-c','image/webp',1,'private-hash','ready',0,1),
 ('v4','rev-current','thumb_720',1,'variants/private-d','image/webp',1,'private-hash','failed',0,1),
 ('v5','rev-old','thumb_320',1,'variants/private-e','image/webp',1,'private-hash','ready',0,1),
 ('v6','rev-old','display_1920',1,'.gallerygo/variants/private-f','image/webp',1,'private-hash','ready',0,0);`); err != nil {
		t.Fatal(err)
	}
	output, err := exec.CommandContext(t.Context(), binary, "doctor", "--config", config, "--image-storage").CombinedOutput()
	if err != nil || !bytes.Contains(output, []byte(`"root_name":"local-demo","state":"observed"`)) || bytes.Contains(output, []byte(root)) {
		t.Fatalf("compiled doctor: %v %s", err, output)
	}
	checkReview := func(output []byte) {
		t.Helper()
		var result struct {
			Review map[string]int `json:"legacy_image_review"`
		}
		if err := json.Unmarshal(output, &result); err != nil || len(result.Review) != 2 || result.Review["held_rows"] != 5 || result.Review["current_preset_conflicts"] != 2 {
			t.Fatalf("wrong review counts: %v %s", err, output)
		}
		for _, private := range []string{"private-", "rev-current", "rev-old", "variants/", "thumb_320", "display_1920"} {
			if bytes.Contains(output, []byte(private)) {
				t.Fatal("diagnostic disclosed private variant information")
			}
		}
	}
	checkReview(output)
	if err := os.Rename(filepath.Join(root, ".gallerygo", "variants"), filepath.Join(root, ".gallerygo", "held")); err != nil {
		t.Fatal(err)
	}
	output, err = exec.CommandContext(t.Context(), binary, "doctor", "--config", config, "--image-storage").Output()
	if err == nil || !bytes.Contains(output, []byte(`"state":"unavailable"`)) || bytes.Contains(output, []byte(root)) {
		t.Fatalf("compiled unavailable report: %v %s", err, output)
	}
	checkReview(output)
	var held int
	if err := db.QueryRowContext(t.Context(), `SELECT count(*) FROM media_variants WHERE cache_review_required=1`).Scan(&held); err != nil || held != 5 {
		t.Fatal("diagnostic changed held rows", held, err)
	}
}
