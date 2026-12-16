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
	if err := run(t.Context(), []string{"doctor", "--config", config}, &output); err != nil || strings.Contains(output.String(), "image_storage") {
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
	output, err := exec.CommandContext(t.Context(), binary, "doctor", "--config", config, "--image-storage").CombinedOutput()
	if err != nil || !bytes.Contains(output, []byte(`"root_name":"local-demo","state":"observed"`)) || bytes.Contains(output, []byte(root)) {
		t.Fatalf("compiled doctor: %v %s", err, output)
	}
	if err := os.Rename(filepath.Join(root, ".gallerygo", "variants"), filepath.Join(root, ".gallerygo", "held")); err != nil {
		t.Fatal(err)
	}
	output, err = exec.CommandContext(t.Context(), binary, "doctor", "--config", config, "--image-storage").CombinedOutput()
	if err == nil || !bytes.Contains(output, []byte(`"state":"unavailable"`)) || bytes.Contains(output, []byte(root)) {
		t.Fatalf("compiled unavailable report: %v %s", err, output)
	}
}
