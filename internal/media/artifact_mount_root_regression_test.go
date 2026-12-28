//go:build linux && (amd64 || arm64)

package media

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func TestArtifactMountInfoNormalizesInteriorExt4RootSlashesWithoutMissingAliases(t *testing.T) {
	fixture := `10 1 8:1 / / rw - ext4 source rw
11 10 8:1 /media//photos /bind-photos ro - ext4 source rw
12 10 8:1 /media///photos//Album /bind-album ro - ext4 source rw
20 10 0:99 / /source ro - tmpfs tmpfs rw
21 20 8:1 /data//private /source/nested ro - ext4 source rw
22 10 8:1 /media//space\040name /space\040mount ro - ext4 source rw
`
	fixture += "23 10 8:1 /media//raw" + string([]byte{0xff}) + "/entry /raw rw - ext4 source rw\n"
	mounts, err := readArtifactMounts(strings.NewReader(fixture))
	if err != nil {
		t.Fatal("valid ext4 root separators were rejected", err)
	}
	if mounts[11].root != "/media/photos" || mounts[12].root != "/media/photos/Album" || mounts[21].root != "/data/private" || mounts[22].root != "/media/space name" || mounts[23].root != "/media/raw"+string([]byte{0xff})+"/entry" {
		t.Fatal("root separators were not normalized to their equivalent paths")
	}
	for _, item := range []struct {
		name        string
		leftID      uint64
		left        string
		rightID     uint64
		right       string
		wantOverlap bool
	}{
		{"same", 10, "/media/photos", 11, "/bind-photos", true},
		{"descendant", 12, "/bind-album/cache", 10, "/media/photos", true},
		{"distinct", 10, "/media/photos-old", 11, "/bind-photos", false},
		{"escaped-space", 10, "/media/space name", 22, "/space mount/child", true},
		{"raw-byte", 10, "/media/raw" + string([]byte{0xff}), 23, "/raw", true},
	} {
		t.Run(item.name, func(t *testing.T) {
			overlap, err := artifactMountPathsOverlap(mounts, item.leftID, item.left, item.rightID, item.right)
			if err != nil || overlap != item.wantOverlap {
				t.Fatalf("overlap=%t want=%t error=%v", overlap, item.wantOverlap, err)
			}
		})
	}
	if overlap, err := artifactMountSourceOverlap(mounts, 10, "/data/private/cache", 20, "/source"); err != nil || !overlap {
		t.Fatalf("nested alias hidden by repeated separators: overlap=%t error=%v", overlap, err)
	}
}

func TestArtifactMountInfoTmpfsRootPreservesNestedAliases(t *testing.T) {
	mounts, err := readArtifactMounts(strings.NewReader(`10 1 0:9 / /base rw - tmpfs tmpfs rw
11 10 0:9 /media//photos///private /alias ro - tmpfs tmpfs rw
`))
	if err != nil {
		t.Fatal(err)
	}
	if overlap, err := artifactMountPathsOverlap(mounts, 10, "/base/media/photos", 11, "/alias"); err != nil || !overlap {
		t.Fatal("tmpfs alias missed", err)
	}
}

func TestArtifactMountRootSeparatorsRetainOwnedBindAlias(t *testing.T) {
	host := os.Getenv("GALLERYGO_HOST_MOUNT_NAMESPACE")
	if host == "" {
		t.Skip("isolated user and mount namespace not requested")
	}
	current, err := os.Readlink("/proc/self/ns/mnt")
	if err != nil || current == host || os.Geteuid() != 0 {
		t.Fatal("test requires a separate owned user and mount namespace", err)
	}
	if err := unix.Mount("", "/", "", unix.MS_REC|unix.MS_PRIVATE, ""); err != nil {
		t.Fatal("cannot make the test namespace private", err)
	}
	base := t.TempDir()
	source, cache := filepath.Join(base, "source"), filepath.Join(base, "cache")
	for _, name := range []string{source, cache} {
		if err := os.Mkdir(name, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := unix.Mount(source, cache, "", unix.MS_BIND, ""); err != nil {
		t.Fatal("cannot create owned bind mount", err)
	}
	t.Cleanup(func() {
		if err := unix.Unmount(cache, unix.MNT_DETACH); err != nil {
			t.Error("cannot remove owned bind mount", err)
		}
	})
	cacheFile, cacheIdentity, err := openArtifactSourceDirectory(cache)
	if err != nil {
		t.Fatal(err)
	}
	defer cacheFile.Close()
	sourceFile, sourceIdentity, err := openArtifactSourceDirectory(source)
	if err != nil {
		t.Fatal(err)
	}
	defer sourceFile.Close()
	data, err := artifactMountData(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
	changed := false
	for i, line := range lines {
		fields := strings.Split(line, " ")
		id, err := artifactMountNumber(fields[0], 64)
		if err != nil || id != cacheIdentity.mountID {
			continue
		}
		if len(fields) < 7 || len(fields[3]) < 3 || fields[3][0] != '/' {
			t.Fatal("owned bind mount has an invalid root description")
		}
		separator := -1
		for j := 6; j < len(fields); j++ {
			if fields[j] == "-" {
				separator = j
				break
			}
		}
		if separator < 0 || separator+1 >= len(fields) || fields[separator+1] != "ext4" {
			t.Fatal("owned bind fixture is not an ext4 mount")
		}
		index := strings.Index(fields[3][1:], "/") + 1
		if index < 2 || index == len(fields[3])-1 {
			t.Fatal("owned bind root lacks an interior separator")
		}
		// Mutate only the in-memory description, not the kernel mount table.
		fields[3] = fields[3][:index] + "/" + fields[3][index:]
		lines[i] = strings.Join(fields, " ")
		changed = true
		break
	}
	if !changed {
		t.Fatal("owned bind mount was absent from mountinfo")
	}
	mounts, err := readArtifactMounts(strings.NewReader(strings.Join(lines, "\n")))
	if err != nil {
		t.Fatal("owned mount description was rejected", err)
	}
	for _, pair := range []struct {
		leftID, rightID uint64
		left, right     string
	}{
		{cacheIdentity.mountID, sourceIdentity.mountID, cache, source},
		{sourceIdentity.mountID, cacheIdentity.mountID, source, cache},
	} {
		overlap, err := artifactMountPathsOverlap(mounts, pair.leftID, pair.left, pair.rightID, pair.right)
		if err != nil || !overlap {
			t.Fatal("repeated root separator hid an owned bind alias", overlap, err)
		}
	}
}

func TestArtifactMountInfoStillRejectsAmbiguousRootAndMountPointPaths(t *testing.T) {
	for _, line := range []string{
		`10 1 8:1 //source /mount rw - ext4 source rw`,
		`10 1 8:1 /source// /mount rw - ext4 source rw`,
		`10 1 8:1 /source//../escape /mount rw - ext4 source rw`,
		`10 1 8:1 /source//./escape /mount rw - ext4 source rw`,
		`10 1 8:1 /source//nested /mount//nested rw - ext4 source rw`,
		`10 1 0:9 /source//nested /mount rw - 9p source rw`,
		`10 1 0:9 /source//../escape /mount rw - tmpfs tmpfs rw`,
		`10 1 0:9 /source//nested /mount//nested rw - tmpfs tmpfs rw`,
		`10 1 0:9 //source /mount rw - tmpfs tmpfs rw`,
		`10 1 0:9 /source// /mount rw - tmpfs tmpfs rw`,
		`10 1 8:1 /source//\777 /mount rw - ext4 source rw`,
	} {
		if _, err := readArtifactMounts(strings.NewReader(line)); err == nil {
			t.Errorf("ambiguous mount record was accepted: %q", line)
		}
	}
}
