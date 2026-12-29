// Command gallerygo runs the private gallery service and database tools.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"gallerygo/internal/app"
	"gallerygo/internal/auth"
	"gallerygo/internal/media"
	"gallerygo/internal/sandbox"
	"gallerygo/internal/store"
	"gallerygo/migrations"
)

var version = "2.0.0-dev.0"

func main() {
	if len(os.Args) > 1 && os.Args[1] == sandbox.StillRenderCommand {
		os.Exit(sandbox.RunStillChild(os.Args[2:]))
	}
	if len(os.Args) > 1 && os.Args[1] == sandbox.ImageHeaderCommand {
		os.Exit(sandbox.RunImageChild(os.Args[2:]))
	}
	if len(os.Args) > 1 && os.Args[1] == sandbox.ChildCommand {
		os.Exit(sandbox.RunChild(os.Args[2:]))
	}
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stderr, nil)))
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, os.Args[1:], os.Stdout); err != nil {
		slog.Error("command failed", "error", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, out io.Writer) error {
	return runWithInput(ctx, args, os.Stdin, out)
}

func runWithInput(ctx context.Context, args []string, input io.Reader, out io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: gallerygo <serve|worker|migrate|bootstrap-admin|doctor|healthcheck|secure-restored-db|version> [--config config.yaml]")
	}
	if args[0] == "version" {
		if len(args) != 1 {
			return errors.New("version accepts no arguments")
		}
		_, err := fmt.Fprintln(out, version)
		return err
	}
	if args[0] != "serve" && args[0] != "worker" && args[0] != "migrate" && args[0] != "doctor" && args[0] != "healthcheck" && args[0] != "bootstrap-admin" && args[0] != "secure-restored-db" {
		return fmt.Errorf("unknown command %q", args[0])
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	flags.SetOutput(out)
	configPath := flags.String("config", "config.yaml", "Path to the YAML configuration")
	var username string
	var passwordStdin bool
	var workerCheck bool
	var imageStorage bool
	var confirmOffline bool
	if args[0] == "secure-restored-db" {
		flags.BoolVar(&confirmOffline, "confirm-offline", false, "Confirm this is an isolated restored copy with all processes stopped")
	}
	if args[0] == "doctor" {
		flags.BoolVar(&imageStorage, "image-storage", false, "Observe source-local image layouts and count held legacy image records")
	}
	if args[0] == "healthcheck" {
		flags.BoolVar(&workerCheck, "worker", false, "Check shared worker readiness from the local database without HTTP")
	}
	if args[0] == "bootstrap-admin" {
		flags.StringVar(&username, "username", "", "Initial administrator username")
		flags.BoolVar(&passwordStdin, "password-stdin", false, "Read one password line from standard input instead of the terminal")
	}
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected positional arguments")
	}
	if args[0] == "secure-restored-db" && !confirmOffline {
		return errors.New("secure-restored-db requires --confirm-offline for an isolated restored copy")
	}
	c, err := app.LoadConfig(*configPath)
	if err != nil {
		return err
	}
	if args[0] == "serve" {
		return app.Serve(ctx, c, version)
	}
	if args[0] == "worker" {
		return app.Worker(ctx, c)
	}
	if args[0] == "healthcheck" && workerCheck {
		state, err := app.WorkerReadiness(ctx, c)
		if err != nil {
			return err
		}
		return json.NewEncoder(out).Encode(state)
	}
	if args[0] == "healthcheck" {
		host, port, _ := net.SplitHostPort(c.Listen)
		if host == "" || host == "0.0.0.0" {
			host = "127.0.0.1"
		}
		if host == "::" {
			host = "::1"
		}
		u := "http://" + net.JoinHostPort(host, port) + "/api/v2/health/ready"
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		if err != nil {
			return err
		}
		response, err := (&http.Client{Timeout: 3 * time.Second}).Do(request)
		if err != nil {
			return err
		}
		defer response.Body.Close()
		if response.StatusCode != http.StatusOK {
			return errors.New("server is not ready")
		}
		_, err = io.Copy(out, io.LimitReader(response.Body, 4096))
		return err
	}
	if args[0] == "secure-restored-db" {
		// Do not create an empty database when a restored path was mistyped.
		info, err := os.Lstat(c.Database)
		if err != nil || !info.Mode().IsRegular() {
			return errors.New("secure-restored-db requires an existing regular database file")
		}
	}
	db, err := store.Open(ctx, c.Database)
	if err != nil {
		return err
	}
	defer db.Close()
	if args[0] == "migrate" {
		if err := store.Migrate(ctx, db, migrations.Files); err != nil {
			return err
		}
		_, err = fmt.Fprintln(out, "Database migrations applied.")
		return err
	}
	if err := store.VerifySchema(ctx, db, migrations.Files); err != nil {
		return err
	}
	if args[0] == "secure-restored-db" {
		// Bound the whole atomic operation; timeout or cancellation rolls it back.
		recoveryCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		result, err := auth.SecureRestoredDatabase(recoveryCtx, db)
		if err != nil {
			return err
		}
		return json.NewEncoder(out).Encode(result)
	}
	if args[0] == "bootstrap-admin" {
		if _, err := auth.NormalizeUsername(username); err != nil {
			return err
		}
		password, err := readPassword(input, out, passwordStdin)
		if err != nil {
			return err
		}
		service, err := auth.New(db, c.Auth)
		if err != nil {
			return err
		}
		user, err := service.Bootstrap(ctx, username, password)
		if err != nil {
			return err
		}
		_, err = fmt.Fprintf(out, "Administrator %s created (%s).\n", user.Username, user.ID)
		return err
	}
	var integrity string
	if err := db.QueryRowContext(ctx, "PRAGMA quick_check").Scan(&integrity); err != nil {
		return err
	}
	if integrity != "ok" {
		return errors.New("database integrity check failed")
	}
	if !imageStorage {
		return json.NewEncoder(out).Encode(map[string]string{"database": "ok", "schema": "ok", "version": version})
	}
	type layout struct {
		RootName string `json:"root_name"`
		State    string `json:"state"`
		Reason   string `json:"reason,omitempty"`
	}
	result := struct {
		Database     string                  `json:"database"`
		Schema       string                  `json:"schema"`
		Version      string                  `json:"version"`
		ImageStorage []layout                `json:"image_storage"`
		Review       media.LegacyImageReview `json:"legacy_image_review"`
	}{Database: "ok", Schema: "ok", Version: version, ImageStorage: make([]layout, 0, len(c.Sources))}
	// The budget bounds the cache query and cooperative processing of all layouts;
	// a stalled kernel filesystem syscall cannot be interrupted by context.
	layoutCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	result.Review, err = media.CheckLegacyImageReview(layoutCtx, db)
	if err != nil {
		return errors.New("could not check legacy image reservations")
	}
	unavailable := false
	for _, source := range c.Sources {
		err := media.CheckImageStorageLayout(layoutCtx, media.SourceRoot{Path: source.Root, Marker: source.Marker})
		if layoutCtx.Err() != nil {
			return layoutCtx.Err()
		}
		state, reason := "observed", ""
		if err != nil {
			state, unavailable = "unavailable", true
			switch {
			case errors.Is(err, media.ErrImageStorageSource):
				reason = "SOURCE_UNAVAILABLE"
			case errors.Is(err, media.ErrImageStorageUnsupported):
				reason = "IMAGE_LAYOUT_UNSUPPORTED"
			default:
				reason = "IMAGE_LAYOUT_UNAVAILABLE"
			}
		}
		result.ImageStorage = append(result.ImageStorage, layout{source.Name, state, reason})
	}
	if err := json.NewEncoder(out).Encode(result); err != nil {
		return err
	}
	if unavailable {
		return errors.New("one or more source-local image layouts are unavailable")
	}
	return nil
}
